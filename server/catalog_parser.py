"""
Addressables v2.7.4 ContentCatalogData (binary catalog.bin) parser for GGXView.
Reads directly from local_data/com.unity.addressables/*.bin and engine_assets/StreamingAssets/aa/catalog.bin
without modifying source directories.
"""

from __future__ import annotations

import hashlib
import os
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple


@dataclass(slots=True)
class DiskBundleIndex:
    """In-memory index of on-disk unity_data/__data and StreamingAssets/*.bundle files."""

    unity_bundles: Dict[str, Dict[str, str]]
    streaming_bundles: Dict[str, str]


def build_disk_bundle_index(
    unity_data_dir: Path,
    streaming_aa_dir: Optional[Path] = None,
    virtual_unity_bundles: Optional[Dict[str, Dict[str, str]]] = None,
) -> DiskBundleIndex:
    """Scan unity_data and StreamingAssets/StandaloneWindows64 once for fast O(1) catalog resolution."""
    unity_bundles: Dict[str, Dict[str, str]] = {}
    if unity_data_dir.is_dir():
        for bdir in unity_data_dir.iterdir():
            if not bdir.is_dir():
                continue
            by_hash: Dict[str, str] = {}
            for child in bdir.iterdir():
                p = child / "__data"
                if p.is_file():
                    by_hash[child.name] = str(p)
            if by_hash:
                unity_bundles[bdir.name] = by_hash

    streaming_bundles: Dict[str, str] = {}
    if streaming_aa_dir is not None:
        sa_dir = streaming_aa_dir / "StandaloneWindows64"
        if sa_dir.is_dir():
            for p in sa_dir.glob("*.bundle"):
                if p.is_file():
                    s = str(p)
                    streaming_bundles[p.name] = s
                    streaming_bundles.setdefault(p.stem, s)
    if virtual_unity_bundles:
        for bname, hashes in virtual_unity_bundles.items():
            if not isinstance(hashes, dict):
                continue
            dst = unity_bundles.setdefault(bname, {})
            for h128, vpath in hashes.items():
                if h128 not in dst:
                    dst[h128] = vpath
    return DiskBundleIndex(unity_bundles=unity_bundles, streaming_bundles=streaming_bundles)


MAGIC = 0x0DE38942
EXPECTED_VERSION = 2
STR_FLAG_DYNAMIC = 0x40000000
STR_MASK_OFFSET = 0x3FFFFFFF


@dataclass(slots=True)
class AssetLocation:
    key: str
    primary_key: str
    internal_id: str
    provider: str
    bundle_name: str
    bundle_hash: str
    dependency_hash: int
    catalog_name: str
    catalog_mtime: float
    bundle_path: Optional[str] = None


def _read_static_str(buf: bytes, off: int) -> Optional[str]:
    if off == 0xFFFFFFFF or off < 4 or off > len(buf):
        return None
    ln = struct.unpack_from("<I", buf, off - 4)[0]
    if ln == 0 or ln >= 16384 or off + ln > len(buf):
        return None
    return buf[off : off + ln].decode("utf-8", "replace")


def _read_dyn_str(buf: bytes, off: int, depth: int = 0) -> List[str]:
    if off == 0xFFFFFFFF or depth > 12 or off < 0 or off > len(buf) - 8:
        return []
    p1, p2 = struct.unpack_from("<II", buf, off)
    parts = _read_dyn_str(buf, p2, depth + 1) if p2 != 0xFFFFFFFF else []
    if p1 != 0xFFFFFFFF:
        if p1 & STR_FLAG_DYNAMIC:
            sub = _read_dyn_str(buf, p1 & STR_MASK_OFFSET, depth + 1)
            part = "/".join(sub) if sub else None
        else:
            part = _read_static_str(buf, p1)
        if part:
            parts.append(part)
    return parts


def read_catalog_str(buf: bytes, off: int) -> Optional[str]:
    if off is None or off == 0xFFFFFFFF:
        return None
    if off & STR_FLAG_DYNAMIC:
        parts = _read_dyn_str(buf, off & STR_MASK_OFFSET)
        return "/".join(parts) if parts else None
    return _read_static_str(buf, off)


def parse_catalog_bin(
    bin_path: Path,
    unity_data_dir: Path,
    streaming_aa_dir: Optional[Path] = None,
    disk_index: Optional[DiskBundleIndex] = None,
) -> Dict[str, List[AssetLocation]]:
    """
    Parse one Addressables 2.7.4 ContentCatalogData binary file.
    Returns mapping: normalized_key -> list of AssetLocation.
    """
    data = bin_path.read_bytes()
    if len(data) < 36:
        raise ValueError(f"Catalog too small: {bin_path}")

    header = struct.unpack_from("<9I", data, 0)
    magic, ver, keys_off, loc_id_off = header[0], header[1], header[2], header[3]
    if magic != MAGIC or ver != EXPECTED_VERSION:
        raise ValueError(
            f"Unsupported catalog header in {bin_path.name}: magic=0x{magic:08x}, ver={ver}"
        )

    entries_end = loc_id_off - 4
    if keys_off >= entries_end or entries_end > len(data):
        raise ValueError(f"Invalid key table bounds in {bin_path.name}")

    table_count = (entries_end - keys_off) // 4
    table = struct.unpack_from(f"<{table_count}I", data, keys_off)
    mtime = bin_path.stat().st_mtime
    catalog_name = bin_path.name

    results: Dict[str, List[AssetLocation]] = {}

    for i in range(0, len(table) - 1, 2):
        key_rec_off = table[i]
        locs_off = table[i + 1]
        if key_rec_off + 8 > len(data) or locs_off < 4 or locs_off > len(data):
            continue

        _, key_val_ptr = struct.unpack_from("<II", data, key_rec_off)
        if key_val_ptr + 4 > len(data):
            continue
        key_str_off = struct.unpack_from("<I", data, key_val_ptr)[0]
        key_str = read_catalog_str(data, key_str_off)
        if not key_str:
            continue

        locs_len = struct.unpack_from("<I", data, locs_off - 4)[0]
        if locs_len == 0 or locs_off + locs_len > len(data):
            continue
        loc_offsets = struct.unpack_from(f"<{locs_len // 4}I", data, locs_off)

        entry_locs: List[AssetLocation] = []
        for lo in loc_offsets:
            if lo + 28 > len(data):
                continue
            pk_off, iid_off, prov_off, deps_off, dep_hash, data_off_self, _ = struct.unpack_from(
                "<7I", data, lo
            )
            pk = read_catalog_str(data, pk_off) or key_str
            iid = read_catalog_str(data, iid_off) or ""
            prov = read_catalog_str(data, prov_off) or ""

            bname = ""
            h128 = ""
            dep_hints: List[str] = []
            if deps_off != 0xFFFFFFFF and deps_off >= 4 and deps_off <= len(data):
                dlen = struct.unpack_from("<I", data, deps_off - 4)[0]
                if dlen >= 4 and deps_off + dlen <= len(data):
                    dep_locs = struct.unpack_from(f"<{dlen // 4}I", data, deps_off)
                    for dl in dep_locs:
                        if dl >= 4 and dl <= len(data):
                            if dl + 8 <= len(data):
                                dpk_off, diid_off = struct.unpack_from("<II", data, dl)
                                dpk = read_catalog_str(data, dpk_off) or ""
                                diid = read_catalog_str(data, diid_off) or ""
                                if dpk:
                                    dep_hints.append(os.path.basename(dpk.replace("\\", "/")))
                                if diid:
                                    dep_hints.append(os.path.basename(diid.replace("\\", "/")))
                            dep_data_off = struct.unpack_from("<I", data, dl - 4)[0]
                            if dep_data_off != 0xFFFFFFFF and dep_data_off + 8 <= len(data):
                                hash_off, bname_off = struct.unpack_from("<II", data, dep_data_off)
                                if hash_off + 16 <= len(data):
                                    cand_h = data[hash_off : hash_off + 16].hex()
                                    cand_b = read_catalog_str(data, bname_off) or ""
                                    if cand_b and not bname:
                                        bname = cand_b
                                        h128 = cand_h
                                    if bname and dep_hints:
                                        break

            bundle_path = resolve_bundle_path(
                unity_data_dir=unity_data_dir,
                streaming_aa_dir=streaming_aa_dir,
                bname=bname,
                h128=h128,
                primary_key=pk,
                internal_id=iid,
                dep_hints=dep_hints,
                disk_index=disk_index,
            )

            entry_locs.append(
                AssetLocation(
                    key=key_str,
                    primary_key=pk,
                    internal_id=iid,
                    provider=prov,
                    bundle_name=bname,
                    bundle_hash=h128,
                    dependency_hash=dep_hash,
                    catalog_name=catalog_name,
                    catalog_mtime=mtime,
                    bundle_path=bundle_path,
                )
            )

        if entry_locs:
            results[key_str] = entry_locs

    return results


def resolve_bundle_path(
    unity_data_dir: Path,
    streaming_aa_dir: Optional[Path],
    bname: str,
    h128: str,
    primary_key: str,
    internal_id: str,
    dep_hints: Optional[Iterable[str]] = None,
    disk_index: Optional[DiskBundleIndex] = None,
) -> Optional[str]:
    if disk_index is not None:
        if bname:
            hashes = disk_index.unity_bundles.get(bname)
            if hashes:
                if h128 and h128 in hashes:
                    return hashes[h128]
                # Prefer a real on-disk bundle over a virtual:// placeholder on hash fallback
                for cand_p in hashes.values():
                    if cand_p and not str(cand_p).startswith("virtual://"):
                        return cand_p
                return next(iter(hashes.values()))
        sa_map = disk_index.streaming_bundles
        if sa_map:
            if dep_hints:
                for hint in dep_hints:
                    hit = sa_map.get(hint)
                    if hit:
                        return hit
            for hint in (
                bname,
                os.path.basename(internal_id.replace("\\", "/")),
                os.path.basename(primary_key.replace("\\", "/")),
            ):
                if hint:
                    hit = sa_map.get(hint)
                    if hit:
                        return hit
        return None

    if bname and h128:
        cand = unity_data_dir / bname / h128 / "__data"
        if cand.is_file():
            return str(cand)
        bdir = unity_data_dir / bname
        if bdir.is_dir():
            for child in bdir.iterdir():
                p = child / "__data"
                if p.is_file():
                    return str(p)

    if streaming_aa_dir is not None:
        sa_dir = streaming_aa_dir / "StandaloneWindows64"
        if sa_dir.is_dir():
            hints: List[str] = list(dep_hints or ())
            hints.extend(
                (
                    bname,
                    os.path.basename(internal_id.replace("\\", "/")),
                    os.path.basename(primary_key.replace("\\", "/")),
                )
            )
            for hint in hints:
                if not hint:
                    continue
                cand = sa_dir / hint
                if cand.is_file():
                    return str(cand)
                if not hint.endswith(".bundle"):
                    cand2 = sa_dir / f"{hint}.bundle"
                    if cand2.is_file():
                        return str(cand2)
    return None


def load_all_catalogs(
    addressables_dir: Path,
    unity_data_dir: Path,
    streaming_aa_dir: Optional[Path] = None,
    virtual_unity_bundles: Optional[Dict[str, Dict[str, str]]] = None,
    mtime_overrides: Optional[Dict[str, float]] = None,
) -> Tuple[Dict[str, AssetLocation], Dict[str, dict]]:
    """
    Discover and parse unique Addressables .bin files (plus optional StreamingAssets/aa/catalog.bin),
    sorted newest-first by mtime then size, backed by an in-memory disk bundle map.
    Returns (best_locations_by_key, stats_per_catalog).
    """
    disk_index = build_disk_bundle_index(
        unity_data_dir,
        streaming_aa_dir,
        virtual_unity_bundles=virtual_unity_bundles,
    )

    bin_files: List[Path] = []
    if addressables_dir.is_dir():
        bin_files.extend(addressables_dir.rglob("*.bin"))
    if streaming_aa_dir and (streaming_aa_dir / "catalog.bin").is_file():
        bin_files.append(streaming_aa_dir / "catalog.bin")

    # Sort newest mtime first, then largest size first
    def _eff_mtime(p: Path) -> float:
        if mtime_overrides:
            for k in (p.as_posix(), p.name):
                if k in mtime_overrides:
                    return float(mtime_overrides[k])
        return p.stat().st_mtime

    bin_files.sort(key=lambda p: (_eff_mtime(p), p.stat().st_size), reverse=True)

    best: Dict[str, AssetLocation] = {}
    stats: Dict[str, dict] = {}
    seen_digests: set[str] = set()

    for bf in bin_files:
        try:
            raw_bytes = bf.read_bytes()
            digest = hashlib.sha1(raw_bytes).hexdigest()
            if digest in seen_digests:
                continue
            seen_digests.add(digest)
            parsed = parse_catalog_bin(bf, unity_data_dir, streaming_aa_dir, disk_index=disk_index)
        except Exception as exc:
            stats[str(bf)] = {"error": str(exc)}
            continue

        total_keys = len(parsed)
        resolved_keys = 0
        for key, locs in parsed.items():
            # Prefer a location whose real bundle exists on disk (over virtual:// placeholders)
            chosen = next(
                (loc for loc in locs if loc.bundle_path and not str(loc.bundle_path).startswith("virtual://")),
                next((loc for loc in locs if loc.bundle_path), locs[0]),
            )
            if chosen.bundle_path:
                resolved_keys += 1

            prev = best.get(key)
            if prev is None:
                best[key] = chosen
            elif not prev.bundle_path and chosen.bundle_path:
                best[key] = chosen

            # Normalize alias keys for scene audio & primary keys
            for alias in _key_aliases(key, chosen):
                prev_a = best.get(alias)
                if prev_a is None or (not prev_a.bundle_path and chosen.bundle_path):
                    best[alias] = chosen

        stats[bf.name] = {
            "path": str(bf),
            "size": bf.stat().st_size,
            "mtime": bf.stat().st_mtime,
            "keys": total_keys,
            "resolved_on_disk": resolved_keys,
        }

    return best, stats


def _key_aliases(key: str, loc: AssetLocation) -> Iterable[str]:
    """Generate normalized lookup aliases (case-exact and trimmed prefixes)."""
    # Example: ASA/10040601/1.ogg -> 10040601/1.ogg
    if key.startswith("ASA/"):
        yield key[4:]
    # Also strip trailing .ogg or extension aliases if needed? Keep exact first;
    # primary_key and internal_id may hold useful hints.
    if loc.primary_key and loc.primary_key != key and "/" in loc.primary_key:
        yield loc.primary_key