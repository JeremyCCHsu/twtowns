# /// script
# requires-python = ">=3.11"
# dependencies = ["geopandas>=1.0", "pyogrio", "scipy", "topojson>=1.9", "shapely>=2.1", "pillow"]
# ///
"""從政府開放資料產生網站用的 data/*.json。

用法：
    uv run scripts/build_data.py              # 全部重建
    uv run scripts/build_data.py boundaries   # 只重建行政區界（另有 rail、freeways、
                                              # water、peaks、highlights、
                                              # village-highlights、places）

資料來源（皆為政府資料開放授權條款第 1 版）：
  * 行政區界、臺鐵、高鐵、國道、經建版地形圖 — 內政部國土測繪中心
  * 交流道座標 — 交通部高速公路局
  * 玉山國家公園山峰點位 — 內政部國家公園署
  * 古蹟與歷史建築 — 文化部文化資產局
  * 景點、餐飲的座標與照片 — 交通部觀光署；缺漏的照片取自維基共享資源（各自標示授權）

water 與 peaks 各需下載約 2 GB 與 4 GB 的經建版地形圖；每個檔案抽出需要的圖層後
就會刪除，只在 .cache/ 留下小型中介檔，重跑時不必再下載。
"""

import csv
import html
import io
import http.cookiejar
import json
import re
import shutil
import ssl
import sys
import tempfile
import urllib.parse
import urllib.request
import warnings
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
import shapely
from scipy.spatial import cKDTree

warnings.filterwarnings("ignore", category=RuntimeWarning)
warnings.filterwarnings("ignore", category=UserWarning)

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data"
CACHE = ROOT / ".cache"

TWD97_TM2 = 3826  # 公尺座標，用來量距離
WGS84 = 4326

# --------------------------------------------------------------------------
# 下載
# --------------------------------------------------------------------------

EMALL = "https://whgis-nlsc.moi.gov.tw/Opendata/Files.aspx"
TGOS = "https://www.tgos.tw/tgos/VirtualDir/Product/"


def _opener():
    jar = http.cookiejar.CookieJar()
    # 部分政府網站的憑證缺少 Python 3.13 起嚴格要求的欄位；仍照常驗證憑證，與瀏覽器一致
    context = ssl.create_default_context()
    context.verify_flags &= ~ssl.VERIFY_X509_STRICT
    context.set_ciphers("DEFAULT:!DHE")  # 有的伺服器 DHE 金鑰過短，改用其他套件
    opener = urllib.request.build_opener(
        urllib.request.HTTPCookieProcessor(jar), urllib.request.HTTPSHandler(context=context)
    )
    opener.addheaders = [("User-Agent", "Mozilla/5.0")]
    return opener


def download_emall(keyword: str, dest: Path) -> None:
    """從「國土測繪圖資e商城」開放資料專區下載檔名以 keyword 開頭的 SHP 檔。

    該站是 ASP.NET WebForms，沒有固定下載網址，只能模擬表單送出並逐頁尋找。
    """
    opener = _opener()
    page = opener.open(EMALL, timeout=60).read().decode()

    def post(target: str):
        form = {"__EVENTTARGET": target, "__EVENTARGUMENT": ""}
        for tag in re.findall(r'<input[^>]+type="hidden"[^>]*>', page):
            name = re.search(r'name="([^"]+)"', tag)
            value = re.search(r'value="([^"]*)"', tag)
            if name and name[1] not in form:
                form[name[1]] = html.unescape(value[1]) if value else ""
        return opener.open(EMALL, urllib.parse.urlencode(form).encode(), timeout=600)

    number = 1
    while True:
        links = re.findall(
            r'title="下載([^"]+?-SHP格式檔案\.zip)" class="but_arc_onlyI bg_blue"'
            r"[^>]*?href=\"javascript:__doPostBack\(&#39;([^&]+)&#39;",
            page,
        )
        for name, target in links:
            if name.startswith(keyword):
                print(f"  下載 {name}")
                with post(target) as response, dest.open("wb") as f:
                    shutil.copyfileobj(response, f, 1 << 20)
                if not zipfile.is_zipfile(dest):
                    raise RuntimeError(f"{name} 下載內容不是 zip")
                return
        number += 1
        pager = re.findall(
            r"href=\"javascript:__doPostBack\(&#39;([^\"]*?)&#39;,&#39;&#39;\)\"[^>]*>"
            rf"\s*(?:<[^>]+>)*\s*{number}\s*<",
            page,
        )
        if not pager:
            raise RuntimeError(f"在 e 商城找不到「{keyword}」")
        page = post(html.unescape(pager[-1])).read().decode()


def download_url(url: str, dest: Path) -> None:
    print(f"  下載 {urllib.parse.unquote(url.rsplit('/', 1)[-1])}")
    quoted = urllib.parse.quote(url, safe=":/%")
    with _opener().open(quoted, timeout=600) as response, dest.open("wb") as f:
        shutil.copyfileobj(response, f, 1 << 20)


# --------------------------------------------------------------------------
# 讀取 zip 內的 shapefile
# --------------------------------------------------------------------------


def real_name(info_name: str) -> str:
    """還原舊 zip 裡以 Big5 儲存、被當成 cp437 解讀的檔名。"""
    try:
        return info_name.encode("cp437").decode("cp950")
    except UnicodeError:
        return info_name


def read_shp(archive: zipfile.ZipFile, member: str) -> gpd.GeoDataFrame:
    names = set(archive.namelist())
    with tempfile.TemporaryDirectory() as tmp:
        for ext in ("shp", "shx", "dbf", "prj"):
            part = member[:-3] + ext
            if part in names:
                (Path(tmp) / f"layer.{ext}").write_bytes(archive.read(part))
        # 各年度的 .cpg 標示不可靠（欄名被截斷等），改為逐一嘗試
        for encoding in ("utf-8", "cp950", "latin1"):
            try:
                return gpd.read_file(Path(tmp) / "layer.shp", encoding=encoding)
            except UnicodeDecodeError:
                continue
    raise RuntimeError(f"無法解讀 {member}")


def fetch_layer(cache_name: str, download, pattern: str = r"\.shp$") -> gpd.GeoDataFrame:
    """下載 zip 並讀取其中符合 pattern 的唯一 shapefile（結果快取）。"""
    cached = CACHE / f"{cache_name}.pkl"
    if cached.exists():
        return pd.read_pickle(cached)
    path = CACHE / f"{cache_name}.zip"
    download(path)
    with zipfile.ZipFile(path) as archive:
        members = [n for n in archive.namelist() if re.search(pattern, n)]
        if len(members) != 1:
            raise RuntimeError(f"{cache_name}: 預期一個圖層，找到 {members}")
        layer = read_shp(archive, members[0])
    layer.to_pickle(cached)
    path.unlink()
    return layer


def write_json(name: str, data) -> None:
    OUT.mkdir(exist_ok=True)
    path = OUT / name
    path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), "utf-8")
    print(f"  → data/{name}（{path.stat().st_size / 1024:.0f} KB）")


# --------------------------------------------------------------------------
# 行政區界
# --------------------------------------------------------------------------


def load_towns() -> gpd.GeoDataFrame:
    towns = fetch_layer(
        "towns",
        lambda p: download_emall("鄉鎮市區界線(TWD97經緯度)", p),
        r"TOWN_MOI_\d+\.shp$",
    )
    # TWD97 經緯度與 WGS84 的差異小於 1 公尺，直接視為 WGS84
    return towns.set_crs(WGS84, allow_override=True)


def label_point(geometry) -> list[float]:
    """標籤放在最大的一塊土地內部。"""
    parts = getattr(geometry, "geoms", [geometry])
    point = max(parts, key=lambda p: p.area).representative_point()
    return [round(point.x, 5), round(point.y, 5)]


def write_topology(filename: str, **layers: gpd.GeoDataFrame) -> None:
    import topojson

    topology = topojson.Topology(
        list(layers.values()), object_name=list(layers), prequantize=1_000_000
    )
    data = json.loads(topology.to_json())
    for collection in data["objects"].values():
        for geometry in collection["geometries"]:
            geometry.pop("id", None)
            geometry.pop("bbox", None)
    write_json(filename, data)


def village_name(name: str) -> str:
    """來源以方括號標記 Big5 沒有的字；其中兩個字只寫了偏旁。"""
    name = name.replace("石[曹]", "石𥕢").replace("[那]拔", "𦰡拔")
    return re.sub(r"[\[\]]", "", name)


def build_boundaries() -> None:
    print("行政區界")
    villages = fetch_layer(
        "villages",
        lambda p: download_emall("村(里)界(TWD97經緯度)", p),
        r"VILLAGE.*\.shp$",
    )
    towns = load_towns().set_index("TOWNCODE")
    counties = fetch_layer(
        "counties",
        lambda p: download_emall("直轄市、縣市界線(TWD97經緯度)", p),
        r"COUNTY_MOI_\d+\.shp$",
    ).set_index("COUNTYCODE")
    if len(towns) != 368 or len(counties) != 22 or set(villages.TOWNCODE) != set(towns.index):
        raise RuntimeError(f"筆數異常：{len(towns)} 鄉鎮市區、{len(counties)} 縣市")

    # 先簡化村里界，再逐級合併成鄉鎮市區與縣市，三個層級的界線才會完全重合
    pieces = gpd.GeoDataFrame(
        {"town": villages.TOWNCODE, "county": villages.COUNTYCODE},
        geometry=shapely.coverage_simplify(villages.geometry.values, 0.00025),  # 約 25 公尺
        crs=WGS84,
    )
    merged = pieces.dissolve("town", aggfunc="first")

    # 「未編定村里」多為離島礁岩與河口，屬於鄉鎮市區的範圍但不是可以塗色的村里
    named = villages.VILLNAME.notna()
    village_rows = gpd.GeoDataFrame(
        {"code": villages.VILLCODE[named], "name": villages.VILLNAME[named].map(village_name)},
        geometry=pieces.geometry[named],
        crs=WGS84,
    ).sort_values("code", ignore_index=True)
    if not village_rows.code.str.fullmatch(r"\d{11}").all() or villages[named].duplicated(
        ["TOWNCODE", "VILLNAME"]
    ).any():
        raise RuntimeError("村里代碼或名稱不符合前端的假設")
    village_rows["label"] = village_rows.geometry.map(label_point)
    totals = villages[named].groupby("TOWNCODE").size()

    town_rows = gpd.GeoDataFrame(
        {
            "code": merged.index,
            "name": towns.TOWNNAME.reindex(merged.index).values,
            "en": towns.TOWNENG.reindex(merged.index).values,
            "county": merged.county.values,
            "villages": totals.reindex(merged.index).values,
            "label": merged.geometry.map(label_point).values,
        },
        geometry=merged.geometry.values,
        crs=WGS84,
    )
    merged = town_rows[["county", "geometry"]].dissolve("county")
    county_rows = gpd.GeoDataFrame(
        {
            "code": merged.index,
            "name": counties.COUNTYNAME.reindex(merged.index).values,
            "en": counties.COUNTYENG.reindex(merged.index).values,
            "label": merged.geometry.map(label_point).values,
        },
        geometry=merged.geometry.values,
        crs=WGS84,
    )
    print(f"  {len(village_rows)} 個村里")
    write_topology("boundaries.json", towns=town_rows, counties=county_rows)
    # 村里另存一檔，前端在背景載入，不拖慢首次顯示
    write_topology("villages.json", villages=village_rows)


# --------------------------------------------------------------------------
# 鐵路與車站
# --------------------------------------------------------------------------


def line_features(rows: gpd.GeoDataFrame, system: str) -> list[dict]:
    features = []
    for name, group in rows.groupby("name"):
        merged = group.geometry.union_all().simplify(8)
        merged = gpd.GeoSeries([merged], crs=TWD97_TM2).to_crs(WGS84).set_precision(1e-5)[0]
        features.append(
            {
                "type": "Feature",
                "properties": {"system": system, "name": name},
                "geometry": merged.__geo_interface__,
            }
        )
    return features


def station_features(points: gpd.GeoDataFrame, names: pd.Series, system) -> list[dict]:
    lonlat = points.geometry.to_crs(WGS84)
    return [
        {
            "type": "Feature",
            "properties": {"system": system(raw), "name": name},
            "geometry": {"type": "Point", "coordinates": [round(p.x, 5), round(p.y, 5)]},
        }
        for raw, name, p in zip(points.MARKNAME1, names, lonlat)
    ]


def build_rail() -> None:
    print("鐵路")
    # data.gov.tw 上「臺灣鐵路」的連結目前指到捷運的檔案，因此從 e 商城下載
    rail = fetch_layer("tra_lines", lambda p: download_emall("臺灣鐵路", p))
    hsr = fetch_layer(
        "hsr_lines",
        lambda p: download_url(
            TGOS + "db6bff0a-58a5-40c1-81fb-ac8312213784/HSRAIL_1130417.zip", p
        ),
    )
    tra_stations = fetch_layer("tra_stations", lambda p: download_emall("臺鐵車站", p))
    hsr_stations = fetch_layer("hsr_stations", lambda p: download_emall("高鐵車站", p))

    # 沒有名稱的是側線與機廠股道；貨場不是路線
    rail = rail[rail.RAILNAME.notna() & ~rail.RAILNAME.str.contains("貨場", na=False)]
    forest = rail.RAILNAME.str.startswith("阿里山林業鐵路")
    tra = rail[~forest].assign(name=lambda d: d.RAILNAME.str.removeprefix("臺鐵"))
    afr = rail[forest].assign(name=lambda d: d.RAILNAME)
    main = hsr[~hsr.HSNAME.str.contains("基地")].assign(name="台灣高速鐵路")
    lines = line_features(main, "hsr") + line_features(tra, "tra") + line_features(afr, "afr")

    # 車站：去掉興建中的站；同一站的前後站、臨時站合併為一點
    tra_stations = tra_stations[~tra_stations.MARKNAME1.str.contains("興建中")].copy()
    short = (
        tra_stations.MARKNAME1.str.replace(r"^(臺鐵|阿里山林業鐵路)", "", regex=True)
        .str.replace(r"\((太魯閣|舊城)\)", r"〔\1〕", regex=True)
        .str.replace(r"\(.*?\)", "", regex=True)
        .str.replace(r"(臨時)?(車站|站)$", "", regex=True)
        .str.replace("〔", "(")
        .str.replace("〕", ")")
    )
    tra_stations["short"] = short
    tra_stations["annex"] = tra_stations.MARKNAME1.str.contains("臨時後站|後站|北站")
    tra_stations["forest"] = tra_stations.MARKNAME1.str.startswith("阿里山")
    tra_stations = tra_stations.sort_values("annex", kind="stable").drop_duplicates(
        ["short", "forest"]
    )
    hsr_short = hsr_stations.MARKNAME1.str.replace(
        r"^[台臺]灣高鐵|高鐵|車站$|站$", "", regex=True
    )
    if len(hsr_stations) != 12 or len(tra_stations) < 230:
        raise RuntimeError(f"車站數異常：{len(hsr_stations)}、{len(tra_stations)}")
    stations = station_features(hsr_stations, hsr_short, lambda _: "hsr") + station_features(
        tra_stations, tra_stations.short, lambda raw: "afr" if raw.startswith("阿里山") else "tra"
    )
    print(f"  {len(lines)} 條路線、{len(stations)} 個車站")
    write_json("rail-lines.json", {"type": "FeatureCollection", "features": lines})
    write_json("rail-stations.json", {"type": "FeatureCollection", "features": stations})


# --------------------------------------------------------------------------
# 高速公路與交流道
# --------------------------------------------------------------------------

FREEWAY_BUREAU = "https://www.freeway.gov.tw/Upload/DownloadFiles/"
INTERCHANGES = {  # data.gov.tw/dataset/166496
    "國1": ["國道1號(平面)_095217.csv", "國道1號(高架)_435259.csv"],
    "國2": ["國道2號_554336.csv"],
    "國2甲": ["國道2甲_562622.csv"],
    "國3": ["國道3號_571285.csv"],
    "國3甲": ["國道3甲_575610.csv"],
    "國4": ["國道4號_112696.csv"],
    "國5": ["國道5號_120055.csv"],
    "國6": ["國道6號_160056.csv"],
    "國8": ["國道8號_164410.csv"],
    "國10": ["國道10號_172464.csv"],
}


# 來源檔的「潭子系統」誤用了潭子交流道的座標；正確位置讀自國土測繪中心底圖
INTERCHANGE_FIXES = {"潭子系統交流道": (120.7163, 24.2010)}


def load_interchanges() -> gpd.GeoDataFrame:
    rows = []
    for road, files in INTERCHANGES.items():
        for file in files:
            path = CACHE / file
            if not path.exists():
                download_url(FREEWAY_BUREAU + file, path)
            raw = path.read_bytes()
            try:
                text = raw.decode("utf-8-sig")
            except UnicodeDecodeError:
                text = raw.decode("cp950")
            for name, km, lng, lat in list(csv.reader(text.splitlines()))[1:]:
                # 高架段的起訖點是與平面段的銜接處，不能進出
                if "高架道路" in name or ("高架" in file and name.endswith("端")):
                    continue
                name = {"潭子": "潭子交流道", "潭子系統": "潭子系統交流道"}.get(name, name)
                lng, lat = INTERCHANGE_FIXES.get(name, (float(lng), float(lat)))
                rows.append((road, name, int(km.removeprefix("高架")), lng, lat))
    table = pd.DataFrame(rows, columns=["road", "name", "km", "lng", "lat"])
    return gpd.GeoDataFrame(
        table, geometry=gpd.points_from_xy(table.lng, table.lat), crs=WGS84
    ).to_crs(TWD97_TM2)


def build_freeways() -> None:
    print("高速公路")
    roads = fetch_layer("roads", lambda p: download_emall("國道及省道", p))
    roads = roads[roads.ROADCLASS1 == "HW"].assign(name=lambda d: d.ROADNUM)
    if set(roads.name) != set(INTERCHANGES):
        raise RuntimeError(f"國道編號與交流道清單不符：{set(roads.name) ^ set(INTERCHANGES)}")
    lines = line_features(roads, "freeway")

    points = load_interchanges()
    shapes = roads.dissolve("name").geometry
    offset = [shapes[p.road].distance(p.geometry) for p in points.itertuples()]
    if max(offset) > 1000:  # 端點常標在銜接的平面道路上，略有偏離是正常的
        raise RuntimeError(f"交流道離國道太遠：{points.name[np.argmax(offset)]}")

    # 系統交流道在每條國道的清單裡各有一筆，合併為一點
    groups: list[dict] = []
    for row in points.rename(columns={"name": "name_"}).itertuples():
        exit_ = f"{row.road} {row.km}K"
        for group in groups:
            if group["name"] == row.name_ and group["points"][0].distance(row.geometry) < 2000:
                group["points"].append(row.geometry)
                if exit_ not in group["exits"]:
                    group["exits"].append(exit_)
                break
        else:
            groups.append({"name": row.name_, "points": [row.geometry], "exits": [exit_]})
    centers = gpd.GeoSeries(
        [shapely.MultiPoint(g["points"]).centroid for g in groups], crs=TWD97_TM2
    ).to_crs(WGS84)
    features = [
        {
            "type": "Feature",
            "properties": {"name": g["name"], "exits": "、".join(g["exits"])},
            "geometry": {"type": "Point", "coordinates": [round(p.x, 5), round(p.y, 5)]},
        }
        for g, p in zip(groups, centers)
    ]
    print(f"  {len(lines)} 條國道、{len(features)} 個交流道")
    write_json("freeway-lines.json", {"type": "FeatureCollection", "features": lines})
    write_json("interchanges.json", {"type": "FeatureCollection", "features": features})


# --------------------------------------------------------------------------
# 經建版地形圖（水域與山頭共用）
# --------------------------------------------------------------------------

TOPO = "經建版地形圖數值資料檔(比例尺{}分之一"
# 每年只更新部分圖幅，所以由新到舊讀取，每個圖幅採用最新的版本。
TOPO_EDITIONS = {
    "25k": [
        f"{year}{TOPO.format('二萬五千')}"
        for year in ("114年第2期", "114年第1期", "113年", "112年", "111年第2期", "110年")
    ],
    "50k": [
        f"{year}{TOPO.format('五萬')}"
        for year in ("113年", "112年", "111年第2期", "111年第1期", "110年")
    ],
    "100k": [f"{year}{TOPO.format('十萬')}" for year in ("114年", "113年", "112年")],
}


def topo_cache(kind: str, edition: str) -> Path:
    return CACHE / f"{kind}-{edition.split('；')[0].replace('(', '-')}.pkl"


@contextmanager
def topo_archive(edition: str):
    """下載一份地形圖並開啟，用完即刪除（每份數百 MB）。"""
    path, inner_path = CACHE / "topo.zip", CACHE / "topo-inner.zip"
    download_emall(edition, path)
    try:
        archive = zipfile.ZipFile(path)
        nested = [n for n in archive.namelist() if n.lower().endswith(".zip")]
        if nested and len(archive.namelist()) < 8:  # 部分年度是 zip 中的 zip
            with archive.open(nested[0]) as src, inner_path.open("wb") as dst:
                shutil.copyfileobj(src, dst, 1 << 20)
            archive.close()
            archive = zipfile.ZipFile(inner_path)
        with archive:
            yield archive
    finally:
        path.unlink(missing_ok=True)
        inner_path.unlink(missing_ok=True)


def topo_layers(archive: zipfile.ZipFile):
    """逐一產生 (檔案路徑, 圖幅編號, 圖層名稱)。"""
    for member in archive.namelist():
        sheet = re.search(r"(?:^|/)(\d{4,5}(?:NE|NW|SE|SW)?)(?=/)", member)
        if member.endswith(".shp") and sheet:
            yield member, sheet[1], real_name(member).rsplit("/", 1)[-1][:-4]


# --------------------------------------------------------------------------
# 水庫與湖泊
# --------------------------------------------------------------------------

# 地形圖沒有標名稱的大型水域：(經度, 緯度) → 名稱
LAKE_NAMES = {(120.4744, 22.4456): "大鵬灣"}


def extract_water(edition: str):
    cached = topo_cache("water", edition)
    if not cached.exists():
        pieces, sheets = [], set()
        with topo_archive(edition) as archive:
            for member, sheet, layer in topo_layers(archive):
                sheets.add(sheet)
                if layer not in ("LakeA", "ReserviorA"):  # 原檔拼字如此
                    continue
                rows = read_shp(archive, member)
                if rows.empty or rows.crs is None:
                    continue
                rows = rows.to_crs(TWD97_TM2)
                rows["name"] = rows["nam"] if "nam" in rows else None
                pieces.append(rows.assign(sheet=sheet)[["name", "sheet", "geometry"]])
        pd.to_pickle((pd.concat(pieces), sheets), cached)
    return pd.read_pickle(cached)


def build_water() -> None:
    print("水庫與湖泊")
    seen, pieces = set(), []
    for edition in TOPO_EDITIONS["25k"]:
        rows, sheets = extract_water(edition)
        pieces.append(rows[rows.sheet.isin(sheets - seen)])
        seen |= sheets
    water = pd.concat(pieces, ignore_index=True)
    water = water[~water.geometry.is_empty & water.geometry.notna()]
    water["geometry"] = water.geometry.make_valid()

    # 跨圖幅的水域被切成數塊：相接的先合併，名稱取面積最大且有標示的那一塊
    whole = gpd.GeoSeries(
        water.geometry.buffer(2).union_all().buffer(-2), crs=TWD97_TM2
    ).explode(ignore_index=True)
    joined = gpd.GeoDataFrame(geometry=whole).sjoin(water, predicate="intersects")
    joined["size"] = water.area.reindex(joined.index_right).values
    joined["name"] = joined.name.map(
        lambda n: re.sub(r"\s", "", n) if isinstance(n, str) else ""
    ).where(lambda n: n.str.contains(r"[\u4e00-\u9fff]") & (n != "無名稱"), "")
    names = (
        joined[joined.name != ""].sort_values("size", ascending=False).groupby(level=0).name.first()
    )
    table = gpd.GeoDataFrame({"name": names.reindex(whole.index).fillna("")}, geometry=whole)
    fixes = gpd.GeoSeries(gpd.points_from_xy(*zip(*LAKE_NAMES)), crs=WGS84).to_crs(TWD97_TM2)
    for point, name in zip(fixes, LAKE_NAMES.values()):
        table.loc[table.contains(point), "name"] = name

    table["ha"] = (table.area / 1e4).round(1)
    table = table[(table.ha >= 1) | ((table.name != "") & (table.ha >= 0.1))]
    table["geometry"] = table.geometry.simplify(8)
    table = table[~table.geometry.is_empty].to_crs(WGS84).sort_values("ha", ascending=False)
    table["geometry"] = table.geometry.set_precision(1e-5)
    features = [
        {
            "type": "Feature",
            "properties": {"name": row.name_, "ha": row.ha, "label": label_point(row.geometry)},
            "geometry": row.geometry.__geo_interface__,
        }
        for row in table.rename(columns={"name": "name_"}).itertuples()
    ]
    print(f"  {len(features)} 處，其中 {(table.name != '').sum()} 處有名稱")
    write_json("water.json", {"type": "FeatureCollection", "features": features})


# --------------------------------------------------------------------------
# 山頭
# --------------------------------------------------------------------------

# 地形圖的造字區字元
PRIVATE_USE = {"\ue06f": "峰", "\ue06e": "雞"}

# 百岳名單與公告標高；標高也用來在多個標高點中挑出正確的那一個
BAIYUE = dict(
    re.match(r"(\D+)(\d+)", item).groups()
    for item in """
玉山3952 雪山3886 玉山東峰3869 玉山北峰3858 玉山南峰3844 秀姑巒山3825 馬博拉斯山3785
南湖大山3742 東小南山3744 中央尖山3705 雪山北峰3703 關山3668 大水窟山3642 南湖大山東峰3632
東郡大山3619 奇萊主山北峰3607 向陽山3603 大劍山3594 雲峰3564 奇萊主山3560 馬利加南山3546
南湖北山3536 大雪山3530 品田山3524 玉山西峰3518 頭鷹山3510 三叉山3496 大霸尖山3492
南湖大山南峰3475 東巒大山3468 無明山3451 巴巴山3449 馬西山3443 北合歡山3422 合歡山東峰3421
小霸尖山3418 合歡山3417 南玉山3383 畢祿山3371 卓社大山3369 奇萊主山南峰3358 南雙頭山3356
能高山南峰3349 志佳陽大山3345 白姑大山3341 八通關山3335 新康山3331 丹大山3325 桃山3325
佳陽山3314 火石山3310 池有山3303 伊澤山3297 卑南主山3295 干卓萬山3284 太魯閣大山3283
轆轆山3279 喀西帕南山3276 內嶺爾山3275 鈴鳴山3272 郡大山3265 能高山3262 火山3258 劍山3253
屏風山3250 小關山3249 義西請馬至山3245 牧山3241 玉山前峰3239 石門山3237 無雙山3231 塔關山3222
馬比杉山3211 達芬尖山3208 雪山東峰3201 南華山3184 關山嶺山3176 海諾南山3174 中雪山3173
閂山3168 甘薯峰3158 西合歡山3145 審馬陣山3141 喀拉業山3133 庫哈諾辛山3115 加利山3112
白石山3110 磐石山3106 帕托魯山3101 北大武山3092 西巒大山3081 塔芬山3070 立霧主山3070
安東軍山3068 光頭山3060 羊頭山3035 布拉克桑山3026 駒盆山3109 六順山2999 鹿山2981
""".split()
)
BAIYUE = {name: int(height) for name, height in BAIYUE.items()}

# 向量檔缺註記的百岳：位置讀自國土測繪中心 WMTS「EMAP5」底圖，標高為公告值
SUPPLEMENT = {
    "品田山": (121.2668, 24.4282),
    "南湖大山東峰": (121.4508, 24.3656),
    "南湖大山南峰": (121.4348, 24.3478),
    "巴巴山": (121.4378, 24.3423),
    "小霸尖山": (121.2521, 24.4556),
    "布拉克桑山": (121.0787, 23.2330),
    "南華山": (121.2860, 24.0390),
}


def extract_topo(edition: str, skip_sheets: set[str]):
    """取出一份地形圖中的山名註記與標高點，略過已有更新版本的圖幅。"""
    cached = topo_cache("topo", edition)
    if not cached.exists():
        labels, heights, sheets = [], [], set()
        with topo_archive(edition) as archive:
            for member, sheet, layer in topo_layers(archive):
                sheets.add(sheet)
                is_label = re.fullmatch(r"第[八十]類註記_[黑棕]色", layer)
                if not is_label and layer not in ("ElevP", "ControlP"):
                    continue
                rows = read_shp(archive, member)
                if rows.empty or rows.crs is None:
                    continue
                rows = rows.to_crs(TWD97_TM2).assign(sheet=sheet)
                if is_label:
                    rows["text"] = rows.TextString
                    rows["tenth"] = layer.startswith("第十")
                    labels.append(rows[["text", "tenth", "sheet", "geometry"]])
                else:
                    rows["z"] = rows[next(c for c in rows.columns if c.startswith("zv"))]
                    heights.append(rows[["z", "sheet", "geometry"]])
        pd.to_pickle((pd.concat(labels), pd.concat(heights), sheets), cached)
    labels, heights, sheets = pd.read_pickle(cached)
    fresh = sheets - skip_sheets
    return labels[labels.sheet.isin(fresh)], heights[heights.sheet.isin(fresh)], sheets


def clean_label(text) -> str:
    if not isinstance(text, str):  # 空白註記讀進來是 NaN
        return ""
    text = re.sub(r"<[^>]+>|[\s()（）]", "", text)
    for char, replacement in PRIVATE_USE.items():
        text = text.replace(char, replacement)
    return text


def build_peaks() -> None:
    print("山頭")
    if len(BAIYUE) != 100:
        raise RuntimeError(f"百岳名單有 {len(BAIYUE)} 座")

    # 比例尺大的在前：同一座山以較精細的圖為準，再用小比例尺補上缺漏的註記
    by_scale, all_heights = {}, []
    for scale, editions in TOPO_EDITIONS.items():
        seen, labels = set(), []
        for edition in editions:
            new_labels, new_heights, sheets = extract_topo(edition, seen)
            seen |= sheets
            labels.append(new_labels)
            all_heights.append(new_heights)
        by_scale[scale] = pd.concat(labels, ignore_index=True)
        print(f"  {scale}: {len(seen)} 幅")

    heights = pd.concat(all_heights, ignore_index=True)
    heights = heights[(heights.z > 0) & (heights.z < 4000) & ~heights.geometry.is_empty]
    heights = heights.reset_index(drop=True)
    coords = np.c_[heights.geometry.x, heights.geometry.y]
    tree = cKDTree(coords)

    peaks: list[dict] = []

    def add(name, x, y, z, reach=1500):
        """同名且相近的視為同一座山，先加入者優先；後加入者可補上缺少的標高。"""
        for peak in peaks:
            if peak["name"] == name and np.hypot(peak["x"] - x, peak["y"] - y) < reach:
                if peak["z"] is None and z is not None:
                    peak.update(x=x, y=y, z=z)
                return
        peaks.append({"name": name, "x": x, "y": y, "z": z})

    # 1. 國家公園署的山峰點位（自帶標高）
    yushan = fetch_layer(
        "yushan_peaks",
        lambda p: download_url(
            TGOS + "73f336e6-493a-4279-8f48-a39557913335/玉山國家公園山峰點位.zip", p
        ),
    ).to_crs(TWD97_TM2)
    for row in yushan.itertuples():
        add({"玉山主峰": "玉山"}.get(row.NAME, row.NAME), row.geometry.x, row.geometry.y, int(row.m))

    # 2. 地形圖註記，配對旁邊的標高點
    for labels in by_scale.values():
        for text, tenth, geometry in zip(labels.text, labels.tenth, labels.geometry):
            name = clean_label(text)
            if len(name) < 2 or not re.search(r"(山|峰|尖|岳|嶽)$", name):
                continue
            if re.search(r"[\ue000-\uf8ff]|[A-Za-z0-9]", name):
                continue
            center = geometry.centroid
            near = sorted(
                (geometry.distance(heights.geometry[i]), i)
                for i in tree.query_ball_point((center.x, center.y), 1200)
            )
            match = next((i for d, i in near if d <= 120), None)
            if name in BAIYUE:
                exact = [i for d, i in near if d <= 600 and abs(heights.z[i] - BAIYUE[name]) <= 12]
                match = exact[0] if exact else match
            # 第十類註記混有聚落名（阿里山、梨山…），只收標高 2500 公尺以上的
            if tenth and (match is None or heights.z[match] < 2500):
                continue
            if match is None:
                add(name, center.x, center.y, None)
            else:
                add(name, *coords[match], int(round(heights.z[match])))

    # 3. 補充清單
    extra = gpd.GeoSeries(gpd.points_from_xy(*zip(*SUPPLEMENT.values())), crs=WGS84)
    for name, point in zip(SUPPLEMENT, extra.to_crs(TWD97_TM2)):
        add(name, point.x, point.y, BAIYUE[name], reach=5000)

    table = pd.DataFrame(peaks)
    # 百岳：同名者中標高最接近公告值的那一座（平地也有「火山」「劍山」）。
    # 8 公里內的其他同名註記是地形圖的異稱（例如南華山也標作「能高山」），予以捨棄。
    table["baiyue"] = False
    for name, height in BAIYUE.items():
        same = table[(table.name == name) & table.z.notna()]
        gap = (same.z - height).abs()
        if gap.empty or gap.min() > 100:
            continue
        best = same.loc[gap.idxmin()]
        table.loc[best.name, "baiyue"] = True
        close = np.hypot(table.x - best.x, table.y - best.y) < 8000
        table = table.drop(table.index[(table.name == name) & close & ~table.baiyue])
    table = table.reset_index(drop=True)
    missing = set(BAIYUE) - set(table.name[table.baiyue])
    print(f"  {len(table)} 座，其中百岳 {table.baiyue.sum()}；缺 {sorted(missing) or '無'}")

    # 重要性：到最近一座更高的山的距離（公里），但低矮的山打折，
    # 以免離島的小丘蓋過名山。前端用來決定在哪個縮放層級出現。
    xy, z = table[["x", "y"]].to_numpy(), table.z.fillna(0).to_numpy()
    importance = []
    for i in range(len(table)):
        higher = z > z[i]
        gap = np.hypot(*(xy[higher] - xy[i]).T).min() if higher.any() else 400_000
        # 標高不明者給中間值，在中等縮放層級出現
        importance.append(round(min(gap / 1000, z[i] / 25), 1) if z[i] else 2.5)
    table["importance"] = importance

    points = gpd.GeoDataFrame(
        table, geometry=gpd.points_from_xy(table.x, table.y), crs=TWD97_TM2
    ).to_crs(WGS84)
    towns = load_towns()[["TOWNCODE", "geometry"]]
    points = points.sjoin(towns, how="left", predicate="within")
    points = points[~points.index.duplicated()].sort_values(
        ["baiyue", "importance"], ascending=False
    )
    features = [
        {
            "type": "Feature",
            "properties": {
                "name": row.name_,
                **({} if pd.isna(row.z) else {"ele": int(row.z)}),
                **({"baiyue": True} if row.baiyue else {}),
                "rank": row.importance,
                **({} if pd.isna(row.TOWNCODE) else {"town": row.TOWNCODE}),
            },
            "geometry": {
                "type": "Point",
                "coordinates": [round(row.geometry.x, 5), round(row.geometry.y, 5)],
            },
        }
        for row in points.rename(columns={"name": "name_"}).itertuples()
    ]
    write_json("peaks.json", {"type": "FeatureCollection", "features": features})


# --------------------------------------------------------------------------
# 代表景點（瀏覽模式）
# --------------------------------------------------------------------------

TOURISM = "https://media.taiwan.net.tw/XMLReleaseAll_public/v2.0/Zh_tw/"
HIGHLIGHTS = ROOT / "scripts" / "highlights.csv"  # 人工挑選與撰寫，可直接編輯


def load_tourism() -> dict[str, list[dict]]:
    """觀光署的景點與餐飲，依名稱分組。"""
    places: dict[str, list[dict]] = {}
    for kind in ("Attraction", "Restaurant"):
        path = CACHE / f"{kind}-json.zip"
        if not path.exists():
            download_url(f"{TOURISM}{kind}-json.zip", path)
        with zipfile.ZipFile(path) as archive:
            data = json.loads(archive.read(f"{kind}List.json").decode("utf-8-sig"))
        for place in next(v for v in data.values() if isinstance(v, list)):
            if place.get("PositionLat") and place.get("PositionLon"):
                places.setdefault(place[f"{kind}Name"], []).append(place)
    return places


# 高雄旅遊網的圖固定為 640x480 以內、瀏覽器可正常嵌入，但拒絕程式下載，無法在此檢查
UNCHECKED_PHOTOS = "https://khh.travel/image/"


def check_photo(url: str) -> dict | None:
    """實際下載一次，確認照片還在、夠大；回傳檔案大小。"""
    from PIL import Image

    try:
        quoted = urllib.parse.quote(url, safe=":/%?=&+,;@~()!*'#")
        with _opener().open(quoted, timeout=25) as response:
            raw = response.read(12_000_000)
        width, height = Image.open(io.BytesIO(raw)).size
        return {"url": quoted, "bytes": len(raw), "ok": width >= 400 and height >= 250}
    except Exception:  # 連結失效、逾時、不是圖片，都視為不可用
        return None


def image_urls(place: dict) -> list[str]:
    return [image["URL"] for image in place.get("Images") or [] if image.get("URL")]


def usable_photo(urls: list[str]) -> str | None:
    """從官方照片中選一張：可用、走 https，檔案優先選 600 KB 以下的。"""
    best = None
    for url in urls[:6]:
        url = re.sub(r"^http:", "https:", url)
        if url.startswith(UNCHECKED_PHOTOS):
            return url
        found = check_photo(url)
        if not found or not found["ok"]:
            continue
        if found["bytes"] < 600_000:
            return found["url"]
        if best is None or found["bytes"] < best["bytes"]:
            best = found
    return best["url"] if best and best["bytes"] < 5_000_000 else None


def checked_photos(wanted: dict[str, list[str]]) -> dict[str, str]:
    """逐張下載檢查照片，回傳 名稱 → 可用的網址。很慢，所以邊做邊記住結果。"""
    path = CACHE / "photos.json"
    known = json.loads(path.read_text()) if path.exists() else {}
    todo = {key: urls for key, urls in wanted.items() if urls and key not in known}
    if todo:
        print(f"  檢查 {len(todo)} 組照片")
    with ThreadPoolExecutor(12) as pool:
        for n, (key, url) in enumerate(zip(todo, pool.map(usable_photo, todo.values())), 1):
            if url:  # 失敗的下次再試
                known[key] = url
            if n % 200 == 0 or n == len(todo):
                path.write_text(json.dumps(known, ensure_ascii=False))
                print(f"    {n}/{len(todo)}", flush=True)
    return known


def commons_photos(files: list[str]) -> dict[str, dict]:
    """維基共享資源的縮圖網址、作者與授權。"""
    result = {}
    for start in range(0, len(files), 20):
        query = {
            "action": "query",
            "format": "json",
            "prop": "imageinfo",
            "iiprop": "url|extmetadata",
            "iiurlwidth": 640,
            "titles": "|".join(f"File:{name}" for name in files[start : start + 20]),
        }
        url = "https://commons.wikimedia.org/w/api.php?" + urllib.parse.urlencode(query)
        request = urllib.request.Request(url, headers={"User-Agent": "map-data-build/1.0"})
        with urllib.request.urlopen(request, timeout=60) as response:
            pages = json.load(response)["query"]["pages"].values()
        for page in pages:
            if "imageinfo" not in page:
                print(f"  共享資源沒有這張照片：{page['title']}")
                continue
            info = page["imageinfo"][0]
            meta = info["extmetadata"]
            author = re.sub(r"<[^>]+>|\s+", " ", meta.get("Artist", {}).get("value", "")).strip()
            license_name = meta.get("LicenseShortName", {}).get("value", "")
            result[page["title"].removeprefix("File:")] = {
                "url": info["thumburl"],
                "credit": f"{html.unescape(author)[:40] or '維基共享資源'}／{license_name}",
                "page": info["descriptionurl"],
            }
    return result


def build_highlights() -> None:
    print("代表景點")
    towns = load_towns()
    shapes = {
        (t.COUNTYNAME, t.TOWNNAME): (t.TOWNCODE, t.geometry)
        for t in towns.to_crs(TWD97_TM2).itertuples()
    }
    with HIGHLIGHTS.open(encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    if {(r["縣市"], r["鄉鎮市區"]) for r in rows} != set(shapes) or len(rows) != len(shapes):
        raise RuntimeError("highlights.csv 必須剛好每個鄉鎮市區一列")
    leads = [r["縣市"] for r in rows if r["縣市代表"]]
    if sorted(leads) != sorted({r["縣市"] for r in rows}):
        raise RuntimeError("highlights.csv 每個縣市必須剛好有一列標為「縣市代表」")

    places = load_tourism()
    to_meters = lambda lng, lat: (
        gpd.GeoSeries(gpd.points_from_xy([lng], [lat]), crs=WGS84).to_crs(TWD97_TM2)[0]
    )
    jobs, problems = [], []
    for row in rows:
        code, shape = shapes[row["縣市"], row["鄉鎮市區"]]
        place = None
        if row["官方名稱"]:
            found = [
                (shape.distance(to_meters(p["PositionLon"], p["PositionLat"])), i, p)
                for i, p in enumerate(places.get(row["官方名稱"], []))
            ]
            if not found:
                problems.append(f"{row['鄉鎮市區']}：官方資料沒有「{row['官方名稱']}」")
                continue
            gap, _, place = min(found, key=lambda x: x[:2])
            lng, lat = place["PositionLon"], place["PositionLat"]
        else:
            lng, lat = float(row["經度"]), float(row["緯度"])
            gap = shape.distance(to_meters(lng, lat))
        if gap > 3000:  # 官方座標偶爾略微超出邊界或落在近海
            problems.append(f"{row['鄉鎮市區']}：{row['名稱']} 離該區 {gap / 1000:.1f} 公里")
        jobs.append((code, row, place, lng, lat))
    if problems:
        raise RuntimeError("\n".join(problems))

    checked = checked_photos(
        {
            row["官方名稱"]: image_urls(place)
            for _, row, place, *_ in jobs
            if place and not row["照片"]
        }
    )
    commons = commons_photos([r["照片"] for r in rows if r["照片"]])

    result = {}
    for code, row, place, lng, lat in sorted(jobs, key=lambda job: job[0]):
        entry = {
            "name": row["名稱"],
            "kind": row["類別"],
            "intro": row["簡介"],
            "lng": round(lng, 5),
            "lat": round(lat, 5),
        }
        if row["約略"]:
            entry["approx"] = True
        if row["照片"] in commons:
            entry["photo"] = commons[row["照片"]]
        elif place and checked.get(row["官方名稱"]):
            entry["photo"] = {"url": checked[row["官方名稱"]], "credit": "交通部觀光署"}
        result[code] = entry
    without = [e["name"] for e in result.values() if "photo" not in e]
    # 縣市的代表景點直接指向所在的鄉鎮市區
    counties = dict(zip(towns.TOWNCODE, towns.COUNTYCODE))
    for code, row, *_ in jobs:
        if row["縣市代表"]:
            result[counties[code]] = code
    print(f"  {len(jobs)} 處；{len(without)} 處沒有照片：{'、'.join(without) or '無'}")
    write_json("highlights.json", result)


# --------------------------------------------------------------------------
# 村里的代表景點
# --------------------------------------------------------------------------

# 文資局開放資料的類別代號：類型名稱、基本分數
HERITAGE = {
    "1.1": ("古蹟", 4.5),
    "1.2": ("歷史建築", 3),
    "1.3": ("聚落", 4.5),
    "1.4": ("紀念建築", 3),
    "3.2": ("史蹟", 4),
}
# 名稱符合者多半不是目的地，或目前無法造訪
DULL = {
    r"停車場|遊客中心|服務區|服務中心|派出所|公所|加油站|轉運站|分館|閱覽室": -4,
    r"暫停|關閉|封閉|整修|興建中|停業|歇業": -8,
    r"旅館|民宿|飯店|酒店|會館|台灣工藝之家|工作室|有限公司|消防局|市議會|殘蹟": -2,
}


def opening(text: str | None, limit: int = 90, skip_background: bool = False) -> str:
    """
    官方介紹的開頭幾句，湊到接近 limit 個字為止。
    skip_background 會略過開頭的時代背景，從談到興建或位置的那一句開始。
    """
    text = re.sub(r"<[^>]+>|【[^】]*】|-景點簡介-", "", html.unescape(text or ""))
    text = re.sub(r"(?<![A-Za-z])\s+|\s+(?![A-Za-z])", "", text)  # 保留英文單字之間的空格
    sentences = [
        re.sub(r"^([0-9０-９一二三四五]{1,2}[\.．、）)]|[\"“”※■●◎★*-]+)+", "", sentence)
        for sentence in re.findall(r"[^。！？]+[。！？]", text)
    ]
    sentences = [x for x in sentences if not re.search(r"休館|閉館|停止開放|暫停開放|公告", x)]
    if skip_background:
        start = next(
            (
                n
                for n, sentence in enumerate(sentences[:6])
                if re.search(r"建於|創建|興建|落成|建造|始建|創立|位於|座落|坐落", sentence)
            ),
            0,
        )
        sentences = sentences[start:]
    result = ""
    for sentence in sentences:
        if result and len(result) + len(sentence) > limit:
            break
        result += sentence
        if len(result) >= limit * 0.6:
            break
    if not result and len(text) >= 8 and not re.search(r"[。！？]", text):
        result = text if len(text) > limit else text + "。"
    if len(result) > limit * 1.4:  # 第一句就太長
        cut = max(result.rfind(mark, 0, limit) for mark in "，、；")
        result = result[: cut if cut > 30 else limit] + "…"
    return result


def place_name(name: str) -> str:
    """去掉官方名稱前後的行政區與備註，例如「新北：」「安南區 / 」「(整修中)」。"""
    name = re.sub(r"^([\u4e00-\u9fff]{2}：|[\u4e00-\u9fff]{1,3}[鄉鎮市區] */ *)", "", name)
    name = re.sub(r"[(（][^()（）]*(獲選|參加|整修|封閉|開放|特色餐廳|預約)[^()（）]*[)）]", "", name)
    return re.sub(r"[_ˍ]+", " ", name).strip()


def village_candidates() -> list[dict]:
    items = []
    for name, places in load_tourism().items():
        for place in places:
            sight = "AttractionID" in place
            images = image_urls(place)
            text = place.get("Description") or ""
            score = min(len(text), 600) / 100 if sight else min(len(text), 300) / 100 - 1
            items.append(
                {
                    "key": place.get("AttractionID") or place["RestaurantID"],
                    "name": place_name(name),
                    "kind": "景點" if sight else "美食",
                    "intro": opening(text),
                    "lng": place["PositionLon"],
                    "lat": place["PositionLat"],
                    "images": images,
                    "source": 0,
                    "score": score + min(len(images), 6) * 0.5,
                }
            )
    for code, (kind, base) in HERITAGE.items():
        path = CACHE / f"heritage-{code}.json"
        if not path.exists():
            download_url(f"https://data.boch.gov.tw/opendata/v2/assetsCase/{code}.json", path)
        for case in json.loads(path.read_text("utf-8-sig")):
            if not (case.get("latitude") and case.get("longitude")):
                continue
            level = case.get("assetsClassifyName") or ""
            photo = case.get("representImage") or {}
            # c 是文資局提供的縮圖
            images = [(photo.get("transform") or {}).get("c"), photo.get("original")]
            text = case.get("briefDescribe") or case.get("pastHistory") or ""
            if len(text) < 20:
                text = case.get("registerReason") or ""
            items.append(
                {
                    "key": case["caseId"],
                    "name": case["caseName"].strip(),
                    "kind": "國定古蹟" if "國定" in level else kind,
                    "intro": opening(text, skip_background=True),
                    "lng": float(case["longitude"]),
                    "lat": float(case["latitude"]),
                    "images": [url for url in images if url],
                    "source": 1,
                    "score": base + (3 if "國定" in level else 0) + min(len(text), 300) / 150,
                }
            )
    for item in items:
        if not item["intro"]:
            item["score"] -= 2
        item["score"] += sum(
            points for pattern, points in DULL.items() if re.search(pattern, item["name"])
        )
    return items


def build_village_highlights() -> None:
    """
    每個村里從官方資料選出分數最高的一處；鄉鎮市區的代表景點所在的村里則沿用該景點。
    沒有任何資料的村里不列入，由前端請使用者推薦。
    """
    print("村里的代表景點")
    villages = fetch_layer(
        "villages",
        lambda p: download_emall("村(里)界(TWD97經緯度)", p),
        r"VILLAGE.*\.shp$",
    ).set_crs(WGS84, allow_override=True)
    villages = villages[villages.VILLNAME.notna()][["VILLCODE", "geometry"]]

    def locate(items: list[dict]) -> pd.Series:
        points = gpd.GeoDataFrame(
            geometry=gpd.points_from_xy([i["lng"] for i in items], [i["lat"] for i in items]),
            crs=WGS84,
        )
        found = points.sjoin(villages, predicate="within").VILLCODE
        return found[~found.index.duplicated()]

    items = [item for item in village_candidates() if item["score"] > 0]
    best: dict[str, dict] = {}
    for index, code in locate(items).items():
        if code not in best or items[index]["score"] > best[code]["score"]:
            best[code] = items[index]

    curated = {
        code: entry
        for code, entry in json.loads((OUT / "highlights.json").read_text()).items()
        if isinstance(entry, dict) and not entry.get("approx")
    }
    towns = list(curated)
    picked = {code: towns[index] for index, code in locate(list(curated.values())).items()}

    photos = checked_photos(
        {item["key"]: item["images"] for code, item in best.items() if code not in picked}
    )
    result: dict[str, dict | str] = dict(picked)
    for code, item in best.items():
        if code in picked:
            continue
        entry = {key: item[key] for key in ("name", "kind", "intro", "source")}
        entry |= {"lng": round(item["lng"], 5), "lat": round(item["lat"], 5)}
        if item["key"] in photos:
            entry["photo"] = photos[item["key"]]
        result[code] = entry
    entries = [e for e in result.values() if isinstance(e, dict)]
    kinds = pd.Series([e["kind"] for e in entries]).value_counts().to_dict()
    print(f"  {len(result)} / {len(villages)} 個村里，{sum('photo' in e for e in entries)} 處有照片")
    print(f"  {kinds}")
    write_json("village-highlights.json", dict(sorted(result.items())))


# --------------------------------------------------------------------------
# 可搜尋的地點（加入地標用）
# --------------------------------------------------------------------------


def build_places() -> None:
    """觀光署的景點與餐飲，加上山頭、湖泊與代表景點，供前端離線搜尋。"""
    print("可搜尋的地點")
    kinds = ["景點", "餐飲", "山", "湖泊"]
    rows = []
    for name, places in load_tourism().items():
        # 觀光工廠另有一份名稱前面加上縣市的重複資料
        name = re.sub(r"^[\u4e00-\u9fff]{2}：", "", name).strip()
        for place in places:
            kind = 0 if "AttractionID" in place else 1
            rows.append((name, kind, place["PositionLon"], place["PositionLat"]))
    for entry in json.loads((OUT / "highlights.json").read_text()).values():
        if isinstance(entry, dict) and not entry.get("approx"):
            rows.append((entry["name"], 0 if entry["kind"] == "景點" else 1, entry["lng"], entry["lat"]))
    for peak in json.loads((OUT / "peaks.json").read_text())["features"]:
        rows.append((peak["properties"]["name"], 2, *peak["geometry"]["coordinates"]))
    for lake in json.loads((OUT / "water.json").read_text())["features"]:
        if lake["properties"]["name"]:
            rows.append((lake["properties"]["name"], 3, *lake["properties"]["label"]))

    table = pd.DataFrame(rows, columns=["name", "kind", "lng", "lat"])
    points = gpd.GeoDataFrame(
        table, geometry=gpd.points_from_xy(table.lng, table.lat), crs=WGS84
    ).to_crs(TWD97_TM2)
    towns = load_towns()[["TOWNCODE", "geometry"]].to_crs(TWD97_TM2)
    # 海邊與離岸的點可能略微超出界線；離任何鄉鎮市區 3 公里以上的視為座標錯誤
    points = points.sjoin_nearest(towns, max_distance=3000)
    points = points[~points.index.duplicated()].rename(columns={"name": "label"})

    kept: dict[str, list] = {}
    for row in points.itertuples():
        same = kept.setdefault(row.label, [])
        if all(row.geometry.distance(other.geometry) > 300 for other in same):
            same.append(row)
    data = [
        [row.label, row.kind, round(row.lng, 5), round(row.lat, 5), row.TOWNCODE]
        for same in kept.values()
        for row in same
    ]
    print(f"  {len(data)} 個地點，略過 {len(table) - len(data)} 筆重複或座標錯誤")
    write_json("places.json", {"kinds": kinds, "places": data})


STEPS = {
    "boundaries": build_boundaries,
    "rail": build_rail,
    "freeways": build_freeways,
    "water": build_water,
    "peaks": build_peaks,
    "highlights": build_highlights,
    "village-highlights": build_village_highlights,
    "places": build_places,
}

if __name__ == "__main__":
    chosen = sys.argv[1:] or list(STEPS)
    unknown = [name for name in chosen if name not in STEPS]
    if unknown:
        sys.exit(f"未知的步驟：{unknown}；可用：{list(STEPS)}")
    CACHE.mkdir(exist_ok=True)
    for name in chosen:
        STEPS[name]()
