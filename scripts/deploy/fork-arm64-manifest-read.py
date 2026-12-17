#!/usr/bin/env python3
"""fork-arm64-contract 工作流的清单读取器：输入候选 sha，输出 GITHUB_OUTPUT 行。"""
import json, sys

def main():
    sha = sys.argv[1]
    m = json.load(open("scripts/deploy/fork-arm64-contract-manifest.json"))
    c = m["candidates"].get(sha)
    if c is None:
        sys.exit("manifest 无此候选——先把它的 sha256 提交进清单")
    for k_src, k_out in (("release_binary_sha256", "release_bin_sha256"),
                         ("contract_testbins_sha256", "testbins_sha256"),
                         ("expected_mem_quota_tests", "quota_n"),
                         ("expected_mem_quiesce_tests", "quiesce_n")):
        print(f"{k_out}={c[k_src]}")

if __name__ == "__main__":
    main()
