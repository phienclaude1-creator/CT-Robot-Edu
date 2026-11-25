/** ESP32 / ESP32-S3 factory UART ROM bootloader uploader (SLIP protocol). */
import { WebSerialTransport, sleep } from "./serialTransport.js";

const SLIP_END = 0xc0;
const SLIP_ESC = 0xdb;
const SLIP_ESC_END = 0xdc;
const SLIP_ESC_ESC = 0xdd;
const BLOCK_SIZE = 0x400;

const u32le = value => Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
const readU16 = (b, at) => b[at] | (b[at + 1] << 8);
const concat = (...parts) => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
};

export function slipEncode(packet) {
  const out = [SLIP_END];
  for (const byte of packet) {
    if (byte === SLIP_END) out.push(SLIP_ESC, SLIP_ESC_END);
    else if (byte === SLIP_ESC) out.push(SLIP_ESC, SLIP_ESC_ESC);
    else out.push(byte);
  }
  out.push(SLIP_END);
  return Uint8Array.from(out);
}

export function slipDecode(packet) {
  const out = [];
  for (let i = 0; i < packet.length; i += 1) {
    const byte = packet[i];
    if (byte === SLIP_ESC) {
      const next = packet[++i];
      if (next === SLIP_ESC_END) out.push(SLIP_END);
      else if (next === SLIP_ESC_ESC) out.push(SLIP_ESC);
      else throw new Error("Gói SLIP ESP32 có escape không hợp lệ.");
    } else out.push(byte);
  }
  return Uint8Array.from(out);
}

export function espChecksum(bytes) {
  let checksum = 0xef;
  for (const byte of bytes) checksum ^= byte;
  return checksum >>> 0;
}

async function readSlipFrame(queue, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let started = false;
  const encoded = [];
  while (Date.now() < deadline) {
    const byte = await queue.readByte(Math.max(1, deadline - Date.now()));
    if (byte == null) break;
    if (byte === SLIP_END) {
      if (!started) { started = true; encoded.length = 0; continue; }
      if (encoded.length) return slipDecode(Uint8Array.from(encoded));
      continue;
    }
    if (started) encoded.push(byte);
  }
  throw new Error("Hết thời gian chờ phản hồi SLIP từ ESP32. Kiểm tra BOOT/EN, TX/RX và cổng serial.");
}

/** Parse one ESP32 factory-ROM response (ROM status trailer is four bytes, not stub's two). */
export function parseEsp32RomResponse(response, opcode) {
  if (!(response instanceof Uint8Array) || response.length < 12 || response[0] !== 0x01 || response[1] !== opcode) {
    throw new Error(`Phản hồi ROM ESP32 cho lệnh 0x${opcode.toString(16)} không hợp lệ.`);
  }
  const size = readU16(response, 2);
  const payload = response.slice(8, 8 + size);
  if (payload.length !== size || payload.length < 4) {
    throw new Error(`Phản hồi ROM ESP32 0x${opcode.toString(16)} thiếu trường trạng thái 4 byte.`);
  }
  const status = payload[payload.length - 4];
  const error = payload[payload.length - 3];
  if (status !== 0) {
    throw new Error(`ROM ESP32 từ chối lệnh 0x${opcode.toString(16)} (status=${status}, error=${error}).`);
  }
  return { response, payload: payload.slice(0, -4), value: response.slice(4, 8) };
}

async function sendCommand(link, opcode, data = new Uint8Array(), checksum = 0, timeoutMs = 5000) {
  const header = Uint8Array.of(0x00, opcode, data.length & 0xff, (data.length >>> 8) & 0xff,
    checksum & 0xff, (checksum >>> 8) & 0xff, (checksum >>> 16) & 0xff, (checksum >>> 24) & 0xff);
  await link.write(slipEncode(concat(header, data)));

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await readSlipFrame(link.queue, Math.max(1, deadline - Date.now()));
    if (response.length < 12 || response[0] !== 0x01 || response[1] !== opcode) continue;
    return parseEsp32RomResponse(response, opcode);
  }
  throw new Error(`ESP32 không phản hồi lệnh 0x${opcode.toString(16)}.`);
}

async function enterBootloader(link, onLog) {
  onLog("Đang thử tự đưa ESP32 vào ROM download mode...");
  try {
    // Common auto-reset sequence used by USB-UART adapters wired to EN and GPIO0.
    await link.setSignals({ dataTerminalReady: false, requestToSend: true });
    await sleep(100);
    await link.setSignals({ dataTerminalReady: true, requestToSend: false });
    await sleep(50);
    await link.setSignals({ dataTerminalReady: false, requestToSend: false });
  } catch (_) {
    onLog("Bộ chuyển USB không điều khiển được BOOT/EN; có thể cần thao tác BOOT + RESET.");
  }
  await sleep(100);
  const syncData = Uint8Array.of(0x07, 0x07, 0x12, 0x20, ...new Uint8Array(32).fill(0x55));
  let lastError;
  for (let attempt = 0; attempt < 7; attempt += 1) {
    link.queue.clear();
    try {
      await sendCommand(link, 0x08, syncData, 0, 1200);
      return;
    } catch (error) {
      lastError = error;
      await sleep(100);
    }
  }
  const manualMessage = "Không tự vào được ROM download mode. Giữ BOOT, nhấn rồi thả EN/RESET, sau đó nhả BOOT. Bấm OK sau khi đã thao tác để phần mềm thử đồng bộ lại.";
  const confirmed = typeof window !== "undefined" && typeof window.confirm === "function"
    ? window.confirm(manualMessage)
    : false;
  if (!confirmed) {
    throw new Error(`Không vào được ROM Bootloader ESP32. ${manualMessage} (${lastError?.message || "Không có phản hồi"})`);
  }

  onLog("Đang chờ ROM download mode sau thao tác BOOT/EN thủ công...");
  for (let attempt = 0; attempt < 8; attempt += 1) {
    link.queue.clear();
    try {
      await sendCommand(link, 0x08, syncData, 0, 1500);
      return;
    } catch (error) {
      lastError = error;
      await sleep(150);
    }
  }
  throw new Error(`Vẫn không nhận được phản hồi ROM ESP32 sau thao tác BOOT/EN. Kiểm tra cáp, cổng serial và mạch auto-reset. (${lastError?.message || "Không có phản hồi"})`);
}

function normalizeImages(buildResult) {
  const raw = buildResult?.artifacts || buildResult?.flashImages;
  if (!Array.isArray(raw) || !raw.length) {
    throw new Error("Bản build ESP32 không có danh sách ảnh Flash đầy đủ (bootloader, partitions và app). Hãy kiểm tra dịch vụ build.");
  }
  return raw.map(item => {
    const data = item.data ?? item.artifact;
    if (typeof data !== "string") throw new Error(`Thiếu dữ liệu ảnh ${item.name || "ESP32"}.`);
    const address = Number(item.address);
    if (!Number.isInteger(address) || address < 0 || address % 0x1000 !== 0) {
      throw new Error(`Địa chỉ Flash không hợp lệ hoặc không căn sector cho ${item.name || "ảnh ESP32"}.`);
    }
    const binary = item.encoding === "utf8" ? new TextEncoder().encode(data) : Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
    if (!binary.length) throw new Error(`Ảnh Flash ${item.name || "ESP32"} rỗng.`);
    const md5 = String(item.md5 || "").toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(md5)) throw new Error(`Thiếu MD5 hợp lệ của ảnh ${item.name || "ESP32"}; hãy cập nhật dịch vụ build.`);
    return { name: item.name || `image-${address.toString(16)}`, address, data: binary, md5 };
  }).sort((a, b) => a.address - b.address);
}

function inferFlashSize(buildResult, images) {
  const supplied = Number(buildResult?.flashSizeBytes);
  const minSize = Math.max(...images.map(image => image.address + image.data.length));
  if (Number.isSafeInteger(supplied) && supplied > 0) {
    if (minSize > supplied) throw new Error("Ảnh firmware vượt dung lượng Flash ESP32 đã khai báo.");
    return supplied;
  }
  // Fallback for older build services. Do not claim a physical chip capacity;
  // use the smallest supported power-of-two region that contains all artifacts.
  let size = 1024 * 1024;
  while (size < minSize && size < 64 * 1024 * 1024) size *= 2;
  if (size < minSize) throw new Error("Không xác định được dung lượng Flash ESP32 từ gói build.");
  return size;
}

async function flashImage(link, image, sequenceStart, onLog, onProgress, totalBytes, sentBefore) {
  const eraseSize = Math.ceil(image.data.length / 0x1000) * 0x1000;
  const blocks = Math.ceil(image.data.length / BLOCK_SIZE);
  const begin = concat(u32le(eraseSize), u32le(blocks), u32le(BLOCK_SIZE), u32le(image.address));
  await sendCommand(link, 0x02, begin, 0, Math.max(12000, eraseSize * 2));

  for (let seq = 0; seq < blocks; seq += 1) {
    const offset = seq * BLOCK_SIZE;
    const data = new Uint8Array(BLOCK_SIZE).fill(0xff);
    data.set(image.data.subarray(offset, Math.min(offset + BLOCK_SIZE, image.data.length)));
    const blockHeader = concat(u32le(BLOCK_SIZE), u32le(seq), u32le(0), u32le(0));
    await sendCommand(link, 0x03, concat(blockHeader, data), espChecksum(data), 8000);
    const sent = Math.min(image.data.length, offset + BLOCK_SIZE);
    onProgress(Math.min(0.99, (sentBefore + sent) / totalBytes));
  }
  onLog(`Đã ghi ${image.name} tại 0x${image.address.toString(16)} (${image.data.length.toLocaleString("vi-VN")} byte).`);
  return image.data.length;
}

export async function uploadEsp32Images(port, buildResult, {
  onLog = () => {}, onProgress = () => {}, boardName = "ESP32", baudRate = 460800,
} = {}) {
  const images = normalizeImages(buildResult);
  const flashSizeBytes = inferFlashSize(buildResult, images);
  const link = new WebSerialTransport(port);
  // Start at the ROM's conservative UART speed for broad USB-UART compatibility.
  await link.open({ baudRate: Math.min(baudRate, 115200), dataBits: 8, stopBits: 1, parity: "none" });
  try {
    await enterBootloader(link, onLog);
    onLog(`Đã đồng bộ ROM Bootloader ${boardName}.`);
    // Attach external SPI flash before any erase/write operation.
    // ROM SPI_ATTACH packet is 8 bytes: normal SPI mapping + legacy mode flag.
    await sendCommand(link, 0x0d, concat(u32le(0), u32le(0)));
    // Mirror esptool's ROM-loader setup. Only total_size is board/build-specific;
    // the remaining SPI flash geometry values follow Espressif's reference values.
    await sendCommand(link, 0x0b, concat(
      u32le(0), u32le(flashSizeBytes), u32le(64 * 1024),
      u32le(4 * 1024), u32le(256), u32le(0xffff),
    ));
    onLog(`Đã cấu hình SPI Flash ${(flashSizeBytes / (1024 * 1024)).toFixed(0)} MB.`);
    const totalBytes = images.reduce((sum, image) => sum + image.data.length, 0);
    let sent = 0;
    for (const image of images) {
      sent += await flashImage(link, image, 0, onLog, onProgress, totalBytes, sent);
      onLog(`Đang xác minh MD5 ${image.name}...`);
      const md5Reply = await sendCommand(
        link,
        0x13,
        concat(u32le(image.address), u32le(image.data.length), u32le(0), u32le(0)),
        0,
        15000,
      );
      const actualMd5 = new TextDecoder().decode(md5Reply.payload).trim().toLowerCase();
      if (actualMd5 !== image.md5) {
        throw new Error(`Xác minh MD5 thất bại cho ${image.name}: mong đợi ${image.md5}, nhận ${actualMd5 || "không có dữ liệu"}.`);
      }
      onLog(`✅ MD5 hợp lệ: ${image.name}.`);
    }
    await sendCommand(link, 0x04, u32le(0), 0, 10000);
    onProgress(1);
    onLog("Nạp ESP32 hoàn tất. Chip đã được yêu cầu khởi động lại từ Flash.");
    return { bytes: totalBytes, images: images.length };
  } finally {
    await link.close();
  }
}
