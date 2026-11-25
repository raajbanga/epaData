import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { PYTHON } from "~/lib/python";
import { parseUploadFile } from "./parse-upload";

/**
 * The hosted build reads uploads with the TypeScript port; locally `scripts/parse_import.py` does.
 * Both must give the same result for the same file.
 */
const hasPython =
  spawnSync(PYTHON, ["-c", "import openpyxl"]).status === 0 &&
  fs.existsSync(path.resolve("scripts", "parse_import.py"));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parse-upload-test-"));
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const FILES: Record<string, string> = {
  "messy.csv":
    '﻿"State","Facility Name","Facility ID","Unit ID","Year","CO2 Mass (short tons)","NOx Mass (short tons)","Associated Generators & Nameplate Capacity (MWe)",Extra\r\n' +
    'AL,"Barry, ""Big""",3,1,2024,"1,234.5",12,"1 (153.1), 2 (10)",x\r\n' +
    "ZZ,Bad,abc,2,2024,-5,1e3,,\r\n" +
    'AL,"multi\nline",3,1,2024,5,,,\r\n\r\n,,,,,,,,\r\n' +
    "KY,Ghent,1356,2,2023.5,inf,0x10,7,\r\n" +
    'KY,Ghent,1356,3,2023,,,"7",',
  "daily.tsv":
    "Facility ID\tUnit ID\tDate\tGross Load (MWh)\n3\t1\t2026-04-01\t10\n3\t1\t2026-04-02\t1\n3\t1\t2026-04-02\t1\n",
  "other.csv": "Transaction ID,Total\n1,5\n",
};

void test(
  "the TypeScript parser matches scripts/parse_import.py",
  { skip: !hasPython && "Python with openpyxl not available" },
  async () => {
    const files = [
      path.resolve("samples", "annual-emissions-sample.csv"),
      path.resolve("samples", "annual-emissions-sample.xlsx"),
      ...Object.entries(FILES).map(([name, text]) => {
        const file = path.join(tmpDir, name);
        fs.writeFileSync(file, text);
        return file;
      }),
    ];
    for (const file of files) {
      const python: unknown = JSON.parse(
        execFileSync(PYTHON, ["scripts/parse_import.py", file], {
          encoding: "utf-8",
          maxBuffer: 1024 ** 3,
        }),
      );
      const typescript: unknown = JSON.parse(
        JSON.stringify(await parseUploadFile(file, fs.readFileSync(file))),
      );
      assert.deepEqual(typescript, python, path.basename(file));
    }
  },
);
