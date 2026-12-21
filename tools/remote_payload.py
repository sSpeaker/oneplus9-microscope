#!/usr/bin/env python3
"""Extract partitions from a remote Android OTA zip (payload.bin) using HTTP range requests.

Usage: remote_payload.py URL OUTDIR [partition ...]
With no partitions, lists them. Stdlib only (Python 3.14 for zstd ops).
"""
import bz2, hashlib, lzma, os, struct, sys, urllib.request

URL = sys.argv[1]


def get(off, n):
    req = urllib.request.Request(URL, headers={"Range": f"bytes={off}-{off + n - 1}"})
    with urllib.request.urlopen(req, timeout=120) as r:
        data = r.read()
    if len(data) != n:
        raise IOError(f"short read {len(data)} != {n} at {off}")
    return data


def size():
    req = urllib.request.Request(URL, method="HEAD")
    with urllib.request.urlopen(req, timeout=60) as r:
        return int(r.headers["Content-Length"])


# ---- zip directory -------------------------------------------------------
def zip_entries(total):
    tail = get(total - 65536, 65536)
    i = tail.rfind(b"PK\x05\x06")
    cd_size, cd_off = struct.unpack_from("<II", tail, i + 12)
    j = tail.rfind(b"PK\x06\x06")  # zip64 EOCD
    if j >= 0:
        cd_size, cd_off = struct.unpack_from("<QQ", tail, j + 40)
    cd = get(cd_off, cd_size)
    p, out = 0, {}
    while p < len(cd) and cd[p:p + 4] == b"PK\x01\x02":
        method = struct.unpack_from("<H", cd, p + 10)[0]
        csize, usize = struct.unpack_from("<II", cd, p + 20)
        nlen, elen, clen = struct.unpack_from("<HHH", cd, p + 28)
        loff = struct.unpack_from("<I", cd, p + 42)[0]
        name = cd[p + 46:p + 46 + nlen].decode()
        extra = cd[p + 46 + nlen:p + 46 + nlen + elen]
        q = 0
        while q < len(extra):
            hid, hl = struct.unpack_from("<HH", extra, q)
            if hid == 1:
                vals, r = [], q + 4
                for flag in (usize, csize, loff):
                    if flag == 0xFFFFFFFF:
                        vals.append(struct.unpack_from("<Q", extra, r)[0]); r += 8
                    else:
                        vals.append(flag)
                usize, csize, loff = vals
            q += 4 + hl
        out[name] = (method, csize, usize, loff)
        p += 46 + nlen + elen + clen
    return out


def entry_data_offset(loff):
    h = get(loff, 30)
    nlen, elen = struct.unpack_from("<HH", h, 26)
    return loff + 30 + nlen + elen


# ---- minimal protobuf ----------------------------------------------------
def varint(b, p):
    v = s = 0
    while True:
        c = b[p]; p += 1
        v |= (c & 0x7F) << s; s += 7
        if not c & 0x80:
            return v, p


def fields(b):
    p, out = 0, []
    while p < len(b):
        key, p = varint(b, p)
        f, wt = key >> 3, key & 7
        if wt == 0:
            v, p = varint(b, p)
        elif wt == 2:
            n, p = varint(b, p); v = b[p:p + n]; p += n
        elif wt == 1:
            v = b[p:p + 8]; p += 8
        elif wt == 5:
            v = b[p:p + 4]; p += 4
        else:
            raise ValueError(f"wire type {wt}")
        out.append((f, v))
    return out


def extents(b):
    d = dict(fields(b))
    return d.get(1, 0), d.get(2, 0)


def main():
    outdir = sys.argv[2]
    want = sys.argv[3:]
    total = size()
    ents = zip_entries(total)
    for meta in ("META-INF/com/android/metadata", "payload_properties.txt"):
        if meta in ents and ents[meta][0] == 0:
            m, cs, us, lo = ents[meta]
            txt = get(entry_data_offset(lo), cs).decode(errors="replace")
            print(f"--- {meta}\n{txt.strip()}\n")
    method, csize, usize, loff = ents["payload.bin"]
    assert method == 0, "payload.bin is compressed in zip"
    base = entry_data_offset(loff)
    hdr = get(base, 24)
    magic, ver, msize, ssize = struct.unpack(">4sQQI", hdr)
    assert magic == b"CrAU", magic
    manifest = get(base + 24, msize)
    data_off = base + 24 + msize + ssize
    block = 4096
    parts = []
    for f, v in fields(manifest):
        if f == 3:
            block = v
        elif f == 13:
            parts.append(v)
    os.makedirs(outdir, exist_ok=True)
    for pv in parts:
        pf = fields(pv)
        name = next(v for f, v in pf if f == 1).decode()
        ops = [v for f, v in pf if f == 8]
        info = dict(fields(next((v for f, v in pf if f == 7), b"")))
        psize, phash = info.get(1, 0), info.get(2, b"")
        if not want:
            print(f"{name:24s} {psize:>12d} ops={len(ops)}")
            continue
        if name not in want:
            continue
        path = os.path.join(outdir, name + ".img")
        with open(path, "wb") as out:
            out.truncate(psize)
            for ob in ops:
                o = fields(ob)
                d = {}
                dst = []
                for f, v in o:
                    if f == 6:
                        dst.append(extents(v))
                    else:
                        d[f] = v
                typ = d.get(1, 0)
                if typ == 6 or typ == 7:  # ZERO / DISCARD (file already zero)
                    continue
                raw = get(data_off + d.get(2, 0), d.get(3, 0))
                if 8 in d and hashlib.sha256(raw).digest() != d[8]:
                    raise ValueError(f"{name}: op data hash mismatch")
                if typ == 0:
                    blob = raw
                elif typ == 1:
                    blob = bz2.decompress(raw)
                elif typ == 8:
                    blob = lzma.decompress(raw)
                elif typ == 14:
                    from compression import zstd
                    blob = zstd.decompress(raw)
                else:
                    raise ValueError(f"{name}: unsupported op type {typ} (delta OTA?)")
                pos = 0
                for start, num in dst:
                    n = num * block
                    out.seek(start * block)
                    out.write(blob[pos:pos + n])
                    pos += n
        h = hashlib.sha256(open(path, "rb").read()).digest()
        print(f"{name}: {psize} bytes, sha256 {'OK' if h == phash else 'MISMATCH'} {h.hex()}")


if __name__ == "__main__":
    main()
