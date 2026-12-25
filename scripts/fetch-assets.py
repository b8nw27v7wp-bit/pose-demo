"""下载 demo 需要的二进制资产（MediaPipe 的 js/wasm 与模型权重、RTMPose / RTMDet-nano ONNX）。

这些文件共约 173MB（含 RTMPose / RTMDet-nano 与可选的 heavy 姿态模型），不进 git；
onnxruntime-web 运行时由 `node scripts/fetch-ort.mjs`（`npm run fetch:ort`）单独下载（约 15MB），
默认 RTMPose 档与 PPE ONNX 后端需要它。

    python scripts/fetch-assets.py

幂等：已存在且 sha256 一致的文件会跳过；加 --force 强制重下并重新校验。
模型 URL、版本、sha256 与许可都在同目录的 assets.lock.json 里（不用 /latest/）。
"""

import argparse
import hashlib
import io
import json
import os
import sys
import tarfile
import urllib.request
import zipfile

TASKS_VISION_VERSION = "1.2.0"
NPM_TGZ = (
    "https://registry.npmjs.org/@mediapipe/tasks-vision/-/"
    f"tasks-vision-{TASKS_VISION_VERSION}.tgz"
)

# 模型锁定清单：URL（固定 /1/，不用 latest）、sha256、license 都在 assets.lock.json。
# 用 __file__ 定位；npm 通过 `py -I scripts/fetch-assets.py` 运行时也能读到同目录文件。
ASSETS_LOCK = os.path.join(os.path.dirname(__file__), "assets.lock.json")

# npm 包里需要挑出来的文件（其余是 .cjs/.map/type 声明，用不到）
VENDOR_FILES = ["package/vision_bundle.mjs"]
VENDOR_WASM_PREFIX = "package/wasm/"
# tasks-vision 1.2.0 完整 wasm 目录应有的文件；上次中断留下半个目录不能算“已装好”
REQUIRED_WASM_FILES = (
    "vision_wasm_internal.js", "vision_wasm_internal.wasm",
    "vision_wasm_module_internal.js", "vision_wasm_module_internal.wasm",
    "vision_wasm_nosimd_internal.js", "vision_wasm_nosimd_internal.wasm",
)


def log(msg):
    print(msg, flush=True)


def download(url, timeout=120):
    req = urllib.request.Request(url, headers={"User-Agent": "pose-demo-fetch/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def write_bytes(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_sha256(path, expected, hint):
    actual = sha256_file(path)
    if actual != expected:
        raise RuntimeError(
            f"sha256 不匹配：{os.path.basename(path)}\n"
            f"  期望 {expected}\n  实际 {actual}\n{hint}"
        )


def load_assets():
    with open(ASSETS_LOCK, "r", encoding="utf-8") as f:
        doc = json.load(f)
    assets = doc.get("assets")
    if not isinstance(assets, list) or not assets:
        raise RuntimeError(f"{ASSETS_LOCK} 里没有 assets 列表")
    for asset in assets:
        missing = [k for k in ("file", "url", "sha256") if not asset.get(k)]
        if missing:
            raise RuntimeError(f"{ASSETS_LOCK} 条目缺少字段 {missing}：{asset}")
    return assets


def fetch_vendor(dest, force):
    vendor = os.path.join(dest, "vendor")
    bundle = os.path.join(vendor, "vision_bundle.mjs")
    wasm_dir = os.path.join(vendor, "wasm")
    vendor_ok = (
        os.path.isfile(bundle) and os.path.getsize(bundle) > 0
        and all(
            os.path.isfile(os.path.join(wasm_dir, f)) and os.path.getsize(os.path.join(wasm_dir, f)) > 0
            for f in REQUIRED_WASM_FILES
        )
    )
    if not force and vendor_ok:
        log(f"[skip] {vendor} 已存在")
        return

    log(f"下载 @mediapipe/tasks-vision@{TASKS_VISION_VERSION} …")
    raw = download(NPM_TGZ)
    log(f"  {len(raw) / 1024 / 1024:.1f} MB")

    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tar:
        for member in tar.getmembers():
            if member.name in VENDOR_FILES:
                out = os.path.join(vendor, os.path.basename(member.name))
                write_bytes(out, tar.extractfile(member).read())
                log(f"  → vendor/{os.path.basename(member.name)}")
            elif member.name.startswith(VENDOR_WASM_PREFIX) and member.isfile():
                name = member.name[len(VENDOR_WASM_PREFIX):]
                if not name:
                    continue
                # npm tarball 理论上可信，但仍按不可信输入处理：拒绝绝对路径与 ..
                # 路径穿越，避免压缩包把文件写到 vendor/ 之外。
                safe = os.path.normpath(name)
                if os.path.isabs(safe) or safe.startswith("..") or safe != name:
                    log(f"  [skip] 可疑路径：{member.name}")
                    continue
                out = os.path.join(wasm_dir, safe)
                write_bytes(out, tar.extractfile(member).read())
                log(f"  → vendor/wasm/{safe}")


def download_with_mirror(url, timeout=180):
    """下载 URL；OpenMMLab 源失败时自动回退到 HuggingFace 镜像（rtmlib 官方镜像仓）。"""
    urls = [url]
    prefix = "https://download.openmmlab.com/"
    if url.startswith(prefix):
        urls.append("https://huggingface.co/Tau-J/RTMPose/resolve/main/" + url[len(prefix):])
    last_err = None
    for u in urls:
        try:
            log(f"  尝试 {u}")
            return download(u, timeout=timeout)
        except Exception as e:  # 网络超时/404/被墙时换镜像
            last_err = e
            log(f"  下载失败（{type(e).__name__}: {e}），尝试下一个源…")
    raise RuntimeError(f"所有下载源均失败，最后一个错误：{last_err}")


def extract_member(data, suffix):
    """从 zip 字节里挑出以 suffix 结尾的成员（防路径穿越，只读内容不落临时目录）。"""
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        cand = [n for n in zf.namelist() if n.endswith(suffix) and not n.startswith("/") and ".." not in n.split("/")]
        if not cand:
            raise RuntimeError(f"zip 里没有以 {suffix} 结尾的文件：{zf.namelist()[:10]}")
        cand.sort(key=len)  # 多个时取路径最短的主模型
        return zf.read(cand[0])


def write_sidecar(out, asset, data):
    side = asset.get("sidecar")
    if not isinstance(side, dict):
        return
    doc = dict(side)
    doc["sha256"] = sha256_bytes(data)
    doc["bytes"] = len(data)
    doc["sourceUrl"] = asset["url"]
    if asset.get("archive_sha256"):
        doc["archiveSha256"] = asset["archive_sha256"]
    with open(out + ".json", "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=2)
        f.write("\n")


def fetch_models(dest, force):
    models = os.path.join(dest, "models")
    for asset in load_assets():
        name = asset["file"]
        url = asset["url"]
        expected = asset["sha256"]
        out = os.path.join(models, name)
        suffix = asset.get("archive_member_suffix")

        if not force and os.path.isfile(out):
            size = os.path.getsize(out) / 1024 / 1024
            log(f"[check] models/{name} 已存在（{size:.1f} MB），校验 sha256 …")
            verify_sha256(
                out, expected,
                "  本地文件损坏或来源已变；确认后加 --force 重新下载。",
            )
            # 只有声明了 sidecar 的资产才需要读文件算 sha256 写 sidecar；.task 等无 sidecar 的不整文件进内存
            if isinstance(asset.get("sidecar"), dict):
                with open(out, "rb") as f:
                    write_sidecar(out, asset, f.read())
            log(f"[skip] models/{name} sha256 一致")
            continue

        log(f"下载 {name} …")
        raw = download_with_mirror(url) if suffix else download(url)
        if suffix:
            if asset.get("archive_sha256"):
                zsha = sha256_bytes(raw)
                if zsha != asset["archive_sha256"]:
                    raise RuntimeError(
                        f"{name} 压缩包 sha256 不匹配：\n"
                        f"  期望 {asset['archive_sha256']}\n  实际 {zsha}\n"
                        "  确认 URL/网络代理后加 --force 重试。"
                    )
            data = extract_member(raw, suffix)
        else:
            data = raw
        actual = sha256_bytes(data)
        if actual != expected:
            raise RuntimeError(
                f"{name} 下载内容 sha256 不匹配：\n"
                f"  期望 {expected}\n  实际 {actual}\n"
                "  确认 URL/网络代理后加 --force 重试。"
            )
        write_bytes(out, data)
        write_sidecar(out, asset, data)
        log(f"  → models/{name}  {len(data) / 1024 / 1024:.1f} MB  "
            f"sha256 一致  license={asset.get('license', '?')}")


def main():
    ap = argparse.ArgumentParser(description="下载 pose-demo 的二进制资产")
    ap.add_argument("--dest", default=os.path.join(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))), "web"), help="输出目录（默认仓库内的 web/）")
    ap.add_argument("--force", action="store_true", help="已存在也重新下载")
    args = ap.parse_args()

    dest = os.path.abspath(args.dest)
    log(f"目标目录：{dest}")
    try:
        fetch_vendor(dest, args.force)
        fetch_models(dest, args.force)
    except Exception as e:  # 网络问题最常见，给出可操作的提示
        log(f"\n失败：{e}")
        log("检查网络；国内可先开代理再重试（本机代理为 127.0.0.1:33210，"
            "必要时 export HTTPS_PROXY=http://127.0.0.1:33210）")
        return 1

    log("\n完成。启动：python serve.py  →  http://127.0.0.1:8765/web/")
    return 0


if __name__ == "__main__":
    sys.exit(main())
