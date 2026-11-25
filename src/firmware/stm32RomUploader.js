/** STM32 factory USART bootloader (AN3155), no CT ROBOT EDU firmware required. */
import { WebSerialTransport, sleep } from "./serialTransport.js";

const ACK = 0x79;
const NACK = 0x1f;
const FLASH_BASE = 0x08000000;

function xor(bytes) { return bytes.reduce((value, byte) => value ^ byte, 0); }
function u32be(value) {
  return Uint8Array.of((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

async function readAck(link, timeoutMs = 1500) {
  const value = await link.queue.readByte(timeoutMs);
  if (value === ACK) return;
  if (value === NACK) throw new Error("Bootloader STM32 trả về NACK: chip từ chối lệnh.");
  throw new Error(value == null
    ? "Không nhận được ACK từ STM32. Kiểm tra BOOT0, RESET, dây TX/RX/GND và chọn đúng cổng USB-UART."
    : `Phản hồi bootloader STM32 không hợp lệ: 0x${value.toString(16).padStart(2, "0")}.`);
}

async function command(link, cmd, timeoutMs) {
  await link.write(Uint8Array.of(cmd, cmd ^ 0xff));
  await readAck(link, timeoutMs);
}

async function sendAddress(link, address) {
  const bytes = u32be(address);
  await link.write(Uint8Array.of(...bytes, xor(bytes)));
  await readAck(link);
}

async function sync(link, onLog) {
  onLog("Đang đồng bộ ROM Bootloader STM32 qua USART (8E1)...");
  for (let attempt = 0; attempt < 5; attempt += 1) {
    link.queue.clear();
    await link.write(Uint8Array.of(0x7f));
    try {
      await readAck(link, 500);
      return;
    } catch (_) {
      await sleep(100);
    }
  }
  throw new Error("Không vào được ROM Bootloader STM32. Đưa BOOT0 lên mức 1, nhấn RESET rồi thử lại; kiểm tra USB-UART nối chéo TX/RX và chung GND.");
}

async function getSupportedCommands(link) {
  await command(link, 0x00);
  const count = await link.queue.readByte(1000);
  if (count == null) throw new Error("STM32 không trả về danh sách lệnh bootloader.");
  const payload = await link.queue.readBytes(count + 1, 1000);
  await readAck(link);
  return new Set(payload.slice(1));
}

async function eraseFlash(link, commands, onLog) {
  if (commands.has(0x44)) {
    onLog("Đang xóa Flash bằng lệnh Extended Erase...");
    await command(link, 0x44);
    // N=0xFFFF means mass erase; XOR of FF FF is 00.
    await link.write(Uint8Array.of(0xff, 0xff, 0x00));
    await readAck(link, 60000);
    return;
  }
  if (commands.has(0x43)) {
    onLog("Đang xóa Flash bằng lệnh Erase...");
    await command(link, 0x43);
    // N=0xFF is the legacy mass-erase selector.
    await link.write(Uint8Array.of(0xff, 0x00));
    await readAck(link, 60000);
    return;
  }
  throw new Error("ROM Bootloader STM32 không cung cấp lệnh xóa Flash được hỗ trợ.");
}

async function writeMemory(link, address, bytes) {
  await command(link, 0x31);
  await sendAddress(link, address);
  const payload = Uint8Array.of(bytes.length - 1, ...bytes);
  await link.write(Uint8Array.of(...payload, xor(payload)));
  await readAck(link, 3000);
}

async function readMemory(link, address, length) {
  await command(link, 0x11);
  await sendAddress(link, address);
  const size = length - 1;
  await link.write(Uint8Array.of(size, size ^ 0xff));
  await readAck(link);
  return link.queue.readBytes(length, 3000);
}

async function go(link, address = FLASH_BASE) {
  // AN3155: the address packet's ACK is the confirmation before the jump.
  await command(link, 0x21);
  await sendAddress(link, address);
}

/**
 * @param {SerialPort} port USB-UART port connected to a supported STM32 ROM USART.
 * @param {Uint8Array|ArrayBuffer} binary application image linked for 0x08000000.
 * @param {object} options Board metadata and callbacks.
 */
export async function uploadStm32Binary(port, binary, {
  onLog = () => {}, onProgress = () => {}, boardName = "STM32", address = FLASH_BASE,
  autoBoot = false, bootSignals = null,
  manualEntry = "Đưa BOOT0 lên mức 1, nhấn RESET rồi nhả RESET.",
} = {}) {
  const bytes = binary instanceof Uint8Array ? binary : new Uint8Array(binary);
  if (!bytes.length) throw new Error("File BIN STM32 rỗng.");
  if (address !== FLASH_BASE) throw new Error("Hiện bộ nạp STM32 chỉ chấp nhận firmware liên kết tại 0x08000000.");

  const link = new WebSerialTransport(port);
  await link.open({ baudRate: 115200, dataBits: 8, stopBits: 1, parity: "even" });
  try {
    const eraseWarning = "Lưu ý: ROM Bootloader sẽ xóa toàn bộ Flash người dùng trước khi ghi chương trình mới. Dữ liệu tự lưu trong Flash/EEPROM giả lập cũng sẽ mất; boot ROM trong System Memory không bị xóa.";
    if (autoBoot && bootSignals) {
      const accepted = typeof window !== "undefined" && typeof window.confirm === "function"
        ? window.confirm(`${boardName}: ${eraseWarning} Tiếp tục nạp?`)
        : false;
      if (!accepted) throw new Error("Đã hủy nạp STM32 trước khi xóa Flash.");
      onLog("Đang tự chuyển STM32 vào chế độ bootloader...");
      await link.setSignals(bootSignals.enter || {});
      await sleep(100);
      await link.setSignals(bootSignals.reset || {});
      await sleep(250);
    } else {
      const message = `${boardName}: ${manualEntry} Kết nối bộ USB-UART 3,3 V đúng chân TX/RX/GND. ${eraseWarning} Bấm OK sau khi đã thao tác và đọc lưu ý để bắt đầu nạp.`;
      onLog(`⚠ ${message}`);
      const confirmed = typeof window !== "undefined" && typeof window.confirm === "function"
        ? window.confirm(message)
        : false;
      if (!confirmed) throw new Error("Đã hủy nạp STM32 trước khi vào ROM Bootloader.");
    }

    await sync(link, onLog);
    const supported = await getSupportedCommands(link);
    onLog(`Đã nhận diện ROM Bootloader STM32; hỗ trợ ${supported.size} lệnh.`);
    await eraseFlash(link, supported, onLog);

    const CHUNK = 256;
    const paddedLength = Math.ceil(bytes.length / 4) * 4;
    const image = new Uint8Array(paddedLength).fill(0xff);
    image.set(bytes);
    const chunks = Math.ceil(image.length / CHUNK);
    onLog(`Đang ghi ${image.length.toLocaleString("vi-VN")} byte vào Flash...`);
    for (let offset = 0; offset < image.length; offset += CHUNK) {
      const block = image.subarray(offset, Math.min(offset + CHUNK, image.length));
      await writeMemory(link, address + offset, block);
      onProgress(Math.min(1, (offset + block.length) / image.length));
    }

    if (supported.has(0x11)) {
      onLog("Đang xác minh dữ liệu Flash...");
      for (let offset = 0; offset < image.length; offset += CHUNK) {
        const count = Math.min(CHUNK, image.length - offset);
        const actual = await readMemory(link, address + offset, count);
        for (let i = 0; i < count; i += 1) {
          if (actual[i] !== image[offset + i]) {
            throw new Error(`Xác minh STM32 thất bại tại địa chỉ 0x${(address + offset + i).toString(16).toUpperCase()}.`);
          }
        }
      }
    } else {
      onLog("ROM không hỗ trợ Read Memory; bỏ qua bước đọc lại và xác minh.");
    }

    onLog("Đang chạy chương trình mới...");
    await go(link, address);
    if (autoBoot && bootSignals?.run) await link.setSignals(bootSignals.run);
    onProgress(1);
    onLog("Nạp STM32 hoàn tất. Mạch đã được yêu cầu chạy từ 0x08000000.");
    return { bytes: bytes.length, chunks };
  } finally {
    await link.close();
  }
}
