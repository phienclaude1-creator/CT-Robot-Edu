import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { DEFAULT_FQBN, resolveFqbn } from "../src/boardTargets.js";

/* Build-only API: biên dịch sketch bằng Arduino CLI và trả artifact.
   Production gọi qua GitHub Actions runner tạm thời; local Vite có thể gọi trực tiếp.
   Module không truy cập cổng USB/COM của người dùng và không thực hiện upload phần cứng. */

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_FILE_NAME = process.platform === "win32" ? "arduino-cli.exe" : "arduino-cli";

export function resolveArduinoCli() {
  const fromEnv = process.env.ARDUINO_CLI_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const bundled = path.join(PROJECT_DIR, "tools", "arduino-cli", CLI_FILE_NAME);
  if (fs.existsSync(bundled)) return bundled;
  return "arduino-cli";
}

export function arduinoCliEnv() {
  const env = { ...process.env };
  const dataDir = path.join(PROJECT_DIR, "tools", "arduino-data");
  const userDir = path.join(PROJECT_DIR, "tools", "arduino-user");
  if (fs.existsSync(dataDir) && !env.ARDUINO_DIRECTORIES_DATA) env.ARDUINO_DIRECTORIES_DATA = dataDir;
  if (fs.existsSync(userDir) && !env.ARDUINO_DIRECTORIES_USER) env.ARDUINO_DIRECTORIES_USER = userDir;
  return env;
}

const CLI_NOT_FOUND_MESSAGE =
  "Không tìm thấy Arduino CLI. Trong môi trường phát triển, hãy cài Arduino CLI và các board core tương ứng; GitHub Actions production tự cài Arduino CLI trước khi chạy build.";

/* =====================================================
   BUILD SKETCH -> ARTIFACTS
   Vite development mode may use this handler locally. In production it is started
   temporarily inside a GitHub Actions runner. The response is streamed as NDJSON
   and never opens a serial port.
===================================================== */


export function handleCompile(req, res) {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.setHeader("Allow", "POST");
          res.end("Method Not Allowed");
          return;
        }

        const MAX_BODY_BYTES = 8 * 1024 * 1024;
        let body = "";
        let bodyBytes = 0;
        let rejected = false;
        const contentLength = Number(req.headers["content-length"] || 0);
        if (contentLength > MAX_BODY_BYTES) {
          res.statusCode = 413;
          res.end("Sketch vượt quá dung lượng cho phép (8 MB).");
          return;
        }
        req.on("data", chunk => {
          if (rejected) return;
          bodyBytes += chunk.length;
          if (bodyBytes > MAX_BODY_BYTES) {
            rejected = true;
            res.statusCode = 413;
            res.end("Sketch vượt quá dung lượng cho phép (8 MB).");
            return;
          }
          body += chunk.toString("utf8");
        });
        req.on("end", () => {
          if (rejected || res.writableEnded) return;

          let code;
          let fqbn;
          try {
            const parsed = JSON.parse(body);
            if (typeof parsed.code !== "string" || !parsed.code.trim()) {
              throw new Error("Không có mã Arduino để biên dịch.");
            }
            code = parsed.code;
            fqbn = resolveFqbn(parsed.fqbn || DEFAULT_FQBN);
            if (!fqbn) throw new Error("FQBN không được hỗ trợ.");
          } catch (error) {
            res.statusCode = 400;
            res.end(error.message || "Dữ liệu biên dịch không hợp lệ.");
            return;
          }

          res.writeHead(200, {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
          });

          let finished = false;
          let child = null;
          let workDir = null;
          let buildTimeout = null;
          const stdoutState = { buffer: "", decoder: new StringDecoder("utf8") };
          const stderrState = { buffer: "", decoder: new StringDecoder("utf8") };
          const send = obj => {
            if (!finished && !res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(obj)}\n`);
          };
          const cleanup = () => {
            if (buildTimeout) clearTimeout(buildTimeout);
            buildTimeout = null;
            if (workDir) {
              try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
              workDir = null;
            }
          };
          const finish = obj => {
            if (finished) return;
            finished = true;
            if (obj && !res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(obj)}\n`);
            if (!res.destroyed && !res.writableEnded) res.end();
            cleanup();
          };
          const forwardLines = state => chunk => {
            state.buffer += state.decoder.write(chunk);
            let newline;
            while ((newline = state.buffer.indexOf("\n")) >= 0) {
              const line = state.buffer.slice(0, newline).trim();
              state.buffer = state.buffer.slice(newline + 1);
              if (line) send({ log: line });
            }
          };
          const flushLine = state => {
            state.buffer += state.decoder.end();
            const line = state.buffer.trim();
            state.buffer = "";
            if (line) send({ log: line });
          };

          res.once("close", () => {
            if (!finished) {
              finished = true;
              try { child?.kill(); } catch (_) {}
              cleanup();
            }
          });

          try {
            workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ctrobot-compile-"));
            const sketchDir = path.join(workDir, "ct_robot");
            const outDir = path.join(workDir, "out");
            fs.mkdirSync(sketchDir, { recursive: true });
            fs.mkdirSync(outDir, { recursive: true });
            fs.writeFileSync(path.join(sketchDir, "ct_robot.ino"), code, "utf8");

            send({ log: `▶ Biên dịch cho ${fqbn}...` });
            child = spawn(
              resolveArduinoCli(),
              ["compile", "--warnings", "all", "--export-binaries", "--fqbn", fqbn, "--output-dir", outDir, sketchDir],
              { shell: false, windowsHide: true, env: arduinoCliEnv() }
            );
            buildTimeout = setTimeout(() => {
              if (finished) return;
              try { child?.kill("SIGTERM"); } catch (_) {}
              finish({ error: "Biên dịch quá thời gian cho phép (240 giây). Hãy thử lại hoặc kiểm tra dịch vụ build." });
            }, 240_000);
            child.stdout.on("data", forwardLines(stdoutState));
            child.stderr.on("data", forwardLines(stderrState));
            child.once("error", error => {
              flushLine(stdoutState);
              flushLine(stderrState);
              finish({ error: error.code === "ENOENT"
                ? CLI_NOT_FOUND_MESSAGE
                : `Không thể chạy arduino-cli: ${error.message}` });
            });
            child.once("close", exitCode => {
              flushLine(stdoutState);
              flushLine(stderrState);
              if (finished) return;
              if (exitCode !== 0) {
                finish({ error: `Biên dịch thất bại (mã lỗi ${exitCode}). Xem log phía trên để biết dòng lỗi cụ thể.` });
                return;
              }
              try {
                const walkFiles = (dir, out = []) => {
                  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                    const full = path.join(dir, entry.name);
                    if (entry.isDirectory()) walkFiles(full, out);
                    else if (entry.isFile()) out.push(full);
                  }
                  return out;
                };
                const files = walkFiles(workDir);
                const findByName = name => files.find(file => path.basename(file) === path.basename(name));
                const isEsp32 = fqbn.startsWith("esp32:");
                const isStm32 = fqbn.startsWith("STMicroelectronics:");

                if (isEsp32) {
                  // Arduino-ESP32 exports flash_args describing the exact offsets used by
                  // the selected board/core/partition scheme. Preserve that map rather than
                  // hard-coding 0x1000/0x8000/0x10000 for every ESP32 family.
                  const flashArgsPath = files.find(file => path.basename(file) === "flash_args");
                  const flashArgs = flashArgsPath ? fs.readFileSync(flashArgsPath, "utf8") : "";
                  const flashSizeMatch = flashArgs.match(/--flash-size\s+([0-9]+)\s*(KB|MB)?/i);
                  const flashUnit = String(flashSizeMatch?.[2] || "MB").toUpperCase();
                  const flashSizeValue = Number(flashSizeMatch?.[1] || 4);
                  const flashSizeBytes = flashSizeMatch
                    ? flashSizeValue * (flashUnit === "KB" ? 1024 : 1024 * 1024)
                    : null;
                  const entries = [];
                  for (const line of flashArgs.split(/\r?\n/)) {
                    const match = line.trim().match(/^(0x[0-9a-f]+|\d+)\s+(.+?)(?:\s+.*)?$/i);
                    if (!match) continue;
                    const file = findByName(match[2]);
                    if (file) entries.push({ address: Number(match[1]), file });
                  }
                  if (!entries.length) {
                    const boot = files.find(file => /\.bootloader\.bin$/i.test(file));
                    const partitions = files.find(file => /\.partitions\.bin$/i.test(file));
                    const bootApp0 = files.find(file => path.basename(file) === "boot_app0.bin");
                    const app = files.find(file => /\.ino\.bin$/i.test(file) && !/bootloader|partitions/i.test(file));
                    const bootAddress = fqbn.includes("esp32s3") ? 0x0000 : 0x1000;
                    if (boot && partitions && bootApp0 && app) {
                      entries.push({ address: bootAddress, file: boot }, { address: 0x8000, file: partitions },
                        { address: 0xe000, file: bootApp0 }, { address: 0x10000, file: app });
                    }
                  }
                  if (!entries.length) {
                    throw new Error("Không tìm thấy flash_args hoặc bộ ảnh bootloader/partitions/app hoàn chỉnh của ESP32. Hãy kiểm tra phiên bản Arduino-ESP32 trong dịch vụ build.");
                  }
                  const unique = [...new Map(entries.map(item => [item.address, item])).values()].sort((a, b) => a.address - b.address);
                  const artifacts = unique.map(({ address, file }) => {
                    const binary = fs.readFileSync(file);
                    return {
                      name: path.basename(file), address, encoding: "base64",
                      data: binary.toString("base64"),
                      md5: createHash("md5").update(binary).digest("hex"),
                    };
                  });
                  const highestAddress = Math.max(...artifacts.map(item => item.address + Buffer.from(item.data, "base64").length));
                  if (flashSizeBytes && highestAddress > flashSizeBytes) {
                    throw new Error(`Ảnh build vượt dung lượng Flash khai báo (${flashSizeBytes} byte).`);
                  }
                  finish({ done: true, format: "esp32-flash", artifacts, flashSizeBytes, fileName: "ESP32 flash image set" });
                  return;
                }

                if (isStm32) {
                  const binFile = files.find(file => /\.ino\.bin$/i.test(file))
                    || files.find(file => /\.bin$/i.test(file) && !/bootloader|partitions/i.test(path.basename(file)));
                  if (!binFile) throw new Error("Biên dịch STM32 thành công nhưng không tìm thấy file ứng dụng .bin.");
                  finish({ done: true, artifact: fs.readFileSync(binFile).toString("base64"), format: "bin", encoding: "base64", address: 0x08000000, fileName: path.basename(binFile) });
                  return;
                }

                const hexFile = files.find(file => /\.ino\.hex$/i.test(file)) || files.find(file => /\.hex$/i.test(file));
                if (!hexFile) throw new Error("Biên dịch thành công nhưng không tìm thấy file .hex của AVR.");
                finish({ done: true, artifact: fs.readFileSync(hexFile, "utf8"), format: "hex", encoding: "utf8", fileName: path.basename(hexFile) });
              } catch (error) {
                finish({ error: error.message || "Biên dịch xong nhưng không đọc được file đầu ra." });
              }
            });
          } catch (error) {
            finish({ error: error.code === "ENOENT"
              ? CLI_NOT_FOUND_MESSAGE
              : `Không thể chuẩn bị sketch biên dịch: ${error.message}` });
          }
        });
}

