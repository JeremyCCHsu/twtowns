# /// script
# requires-python = ">=3.11"
# dependencies = ["geopandas>=1.0", "pyogrio", "scipy", "topojson>=1.9"]
# ///
"""從政府開放資料產生網站用的 data/*.json。

用法：
    uv run scripts/build_data.py              # 全部重建
    uv run scripts/build_data.py boundaries   # 只重建行政區界（另有 rail、peaks）

資料來源（皆為政府資料開放授權條款第 1 版）：
  * 行政區界、臺鐵、高鐵、經建版地形圖 — 內政部國土測繪中心
  * 玉山國家公園山峰點位 — 內政部國家公園署

peaks 需要下載約 4 GB 的經建版地形圖；每個檔案抽出需要的圖層後就會刪除，
只在 .cache/ 留下小型中介檔，重跑時不必再下載。
"""

import html
import http.cookiejar
import json
import re
import shutil
import sys
import tempfile
import urllib.parse
import urllib.request
import warnings
import zipfile
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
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
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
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


def build_boundaries() -> None:
    import topojson

    print("行政區界")
    towns = load_towns()
    counties = fetch_layer(
        "counties",
        lambda p: download_emall("直轄市、縣市界線(TWD97經緯度)", p),
        r"COUNTY_MOI_\d+\.shp$",
    )
    if len(towns) != 368 or len(counties) != 22:
        raise RuntimeError(f"筆數異常：{len(towns)} 鄉鎮市區、{len(counties)} 縣市")

    def label_point(geometry):
        """標籤放在最大的一塊土地內部。"""
        parts = getattr(geometry, "geoms", [geometry])
        point = max(parts, key=lambda p: p.area).representative_point()
        return [round(point.x, 5), round(point.y, 5)]

    town_rows = gpd.GeoDataFrame(
        {
            "code": towns.TOWNCODE,
            "name": towns.TOWNNAME,
            "en": towns.TOWNENG,
            "county": towns.COUNTYCODE,
            "label": towns.geometry.map(label_point),
        },
        geometry=towns.geometry.make_valid(),
        crs=WGS84,
    ).sort_values("code", ignore_index=True)

    # 縣市界由鄉鎮市區界合併而成，兩個層級簡化後的界線才會完全重合
    names = counties.set_index("COUNTYCODE")
    merged = town_rows.dissolve("county")
    county_rows = gpd.GeoDataFrame(
        {
            "code": merged.index,
            "name": names.COUNTYNAME.reindex(merged.index).values,
            "en": names.COUNTYENG.reindex(merged.index).values,
            "label": merged.geometry.map(label_point).values,
        },
        geometry=merged.geometry.values,
        crs=WGS84,
    )

    topology = topojson.Topology(
        [town_rows, county_rows],
        object_name=["towns", "counties"],
        prequantize=False,
        shared_coords=False,
    )
    topology = topology.toposimplify(0.00025, prevent_oversimplify=True)  # 約 25 公尺
    data = json.loads(topology.topoquantize(1_000_000).to_json())
    for collection in data["objects"].values():
        for geometry in collection["geometries"]:
            geometry.pop("id", None)
            geometry.pop("bbox", None)
    write_json("boundaries.json", data)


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
# 山頭
# --------------------------------------------------------------------------

TOPO = "經建版地形圖數值資料檔(比例尺{}分之一"
# 每年只更新部分圖幅，所以由新到舊讀取，每個圖幅採用最新的版本。
# 比例尺大的在前：同一座山以較精細的圖為準，再用小比例尺補上缺漏的註記。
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
    cached = CACHE / f"topo-{edition.split('；')[0].replace('(', '-')}.pkl"
    if not cached.exists():
        path = CACHE / "topo.zip"
        inner_path = CACHE / "topo-inner.zip"
        download_emall(edition, path)
        outer = zipfile.ZipFile(path)
        nested = [n for n in outer.namelist() if n.lower().endswith(".zip")]
        if nested and len(outer.namelist()) < 8:  # 部分年度是 zip 中的 zip
            with outer.open(nested[0]) as src, inner_path.open("wb") as dst:
                shutil.copyfileobj(src, dst, 1 << 20)
            outer.close()
            path.unlink()
            path = inner_path
            outer = zipfile.ZipFile(path)
        labels, heights, sheets = [], [], set()
        with outer:
            for member in outer.namelist():
                sheet = re.search(r"(?:^|/)(\d{4,5}(?:NE|NW|SE|SW)?)(?=/)", member)
                if not member.endswith(".shp") or not sheet:
                    continue
                sheets.add(sheet[1])
                layer = real_name(member).rsplit("/", 1)[-1][:-4]
                is_label = re.fullmatch(r"第[八十]類註記_[黑棕]色", layer)
                if not is_label and layer not in ("ElevP", "ControlP"):
                    continue
                rows = read_shp(outer, member)
                if rows.empty or rows.crs is None:
                    continue
                rows = rows.to_crs(TWD97_TM2).assign(sheet=sheet[1])
                if is_label:
                    rows["text"] = rows.TextString
                    rows["tenth"] = layer.startswith("第十")
                    labels.append(rows[["text", "tenth", "sheet", "geometry"]])
                else:
                    rows["z"] = rows[next(c for c in rows.columns if c.startswith("zv"))]
                    heights.append(rows[["z", "sheet", "geometry"]])
        path.unlink()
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


STEPS = {"boundaries": build_boundaries, "rail": build_rail, "peaks": build_peaks}

if __name__ == "__main__":
    chosen = sys.argv[1:] or list(STEPS)
    unknown = [name for name in chosen if name not in STEPS]
    if unknown:
        sys.exit(f"未知的步驟：{unknown}；可用：{list(STEPS)}")
    CACHE.mkdir(exist_ok=True)
    for name in chosen:
        STEPS[name]()
