/* =====================================================
   NẠP AVR QUA USB - Arduino Nano/UNO (STK500v1)
   Hoạt động hoàn toàn tại trình duyệt sau khi đã có file HEX.
   Hỗ trợ tự reset DTR/RTS và reset thủ công khi board không có Auto Reset.
===================================================== */

const PAGE_SIZE = 128;            // ATmega328P: 128 byte / trang
const FLASH_SIZE = 32 * 1024;     // 32 KB flash
const OPTIBOOT_START = 0x7e00;    // UNO / Nano Optiboot (512 byte)
const OLD_NANO_START = 0x7800;    // Nano bootloader cũ (2 KB)

const STK_INSYNC = 0x14;
const STK_OK = 0x10;
const CRC_EOP = 0x20;
const MEM_FLASH = 0x46; // 'F'

const CMD_GET_SYNC = 0x30;
const CMD_ENTER_PROGMODE = 0x50;
const CMD_LEAVE_PROGMODE = 0x51;
const CMD_LOAD_ADDRESS = 0x55;
const CMD_PROG_PAGE = 0x64;
const CMD_READ_PAGE = 0x74;
const CMD_READ_SIGNATURE = 0x75;

const ATMEGA328P_SIGNATURE = [0x1e, 0x95, 0x0f];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export const AVR_BOOTLOADER_PROFILES = Object.freeze({
  nano: { label: "Arduino Nano Classic", baudRates: [115200, 57600], bootloaderStart: OPTIBOOT_START },
  "nano-old": { label: "Arduino Nano Classic (bootloader cũ)", baudRates: [57600, 115200], bootloaderStart: OLD_NANO_START },
  uno: { label: "Arduino UNO R3", baudRates: [115200, 57600], bootloaderStart: OPTIBOOT_START },
});

/* =====================================================
   INTEL HEX → mảng byte flash (Cho AVR)
===================================================== */

export function parseIntelHex(text, { flashSize = FLASH_SIZE, bootloaderStart = OPTIBOOT_START } = {}) {
  if (typeof text !== "string" || !text.trim()) throw new Error("File .hex rỗng hoặc không hợp lệ.");
  const flash = new Uint8Array(flashSize).fill(0xff);
  let base = 0;
  let length = 0;
  let hasData = false;
  let hasEndRecord = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line[0] !== ":" || line.length < 11 || line.length % 2 !== 1) {
      throw new Error("File .hex không đúng định dạng Intel HEX.");
    }

    const bytes = [];
    for (let i = 1; i + 1 < line.length; i += 2) {
      const value = Number.parseInt(line.slice(i, i + 2), 16);
      if (!Number.isInteger(value)) throw new Error("File .hex có ký tự không phải hệ thập lục phân.");
      bytes.push(value);
    }

    const count = bytes[0];
    const address = (bytes[1] << 8) | bytes[2];
    const type = bytes[3];
    const data = bytes.slice(4, 4 + count);
    if (bytes.length !== count + 5 || data.length !== count) {
      throw new Error("Độ dài bản ghi Intel HEX không khớp.");
    }

    const checksum = bytes.reduce((sum, byte) => sum + byte, 0) & 0xff;
    if (checksum !== 0) throw new Error("Sai checksum trong file .hex.");

    if (type === 0x00) {
      for (let i = 0; i < count; i += 1) {
        const absoluteAddress = base + address + i;
        if (absoluteAddress >= flashSize) {
          throw new Error(`Chương trình vượt quá Flash (${flashSize} byte).`);
        }
        flash[absoluteAddress] = data[i];
        length = Math.max(length, absoluteAddress + 1);
      }
      hasData ||= count > 0;
    } else if (type === 0x01) {
      hasEndRecord = true;
      break;
    } else if (type === 0x02) {
      if (count !== 2) throw new Error("Bản ghi địa chỉ phân đoạn Intel HEX không hợp lệ.");
      base = ((data[0] << 8) | data[1]) << 4;
    } else if (type === 0x04) {
      if (count !== 2) throw new Error("Bản ghi địa chỉ tuyến tính Intel HEX không hợp lệ.");
      base = ((data[0] << 8) | data[1]) << 16;
    } else if (type !== 0x03 && type !== 0x05) {
      throw new Error(`Loại bản ghi .hex không hỗ trợ: ${type}`);
    }
  }

  if (!hasData) throw new Error("File .hex không chứa dữ liệu chương trình.");
  if (!hasEndRecord) throw new Error("File .hex thiếu bản ghi kết thúc EOF.");
  if (length > bootloaderStart) throw new Error("Chương trình đè lên bootloader, không thể nạp an toàn.");
  return { flash, length };
}

/* =====================================================
   Lớp đọc/ghi serial với timeout
===================================================== */

class StkConnection {
  constructor(port) {
    this.port = port;
    this.buffer = [];
    this.reader = null;
    this.writer = null;
    this.readError = null;
  }

  async open(baudRate) {
    await this.port.open({ baudRate, dataBits: 8, stopBits: 1, parity: "none", bufferSize: 4096 });
    if (!this.port.readable || !this.port.writable) {
      throw new Error("Cổng USB không cung cấp luồng đọc/ghi Serial.");
    }
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    this.pump();
  }

  pump() {
    this.pumpPromise = (async () => {
      try {
        while (true) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value?.length) {
            for (const byte of value) this.buffer.push(byte);
            // Giới hạn bộ đệm để tránh giữ vô hạn dữ liệu nhiễu khi sai baudrate.
            if (this.buffer.length > 8192) this.buffer.splice(0, this.buffer.length - 8192);
          }
        }
      } catch (error) {
        this.readError = error;
      }
    })();
  }

  async readByte(timeoutMs = 1000) {
    const end = Date.now() + timeoutMs;
    while (this.buffer.length === 0) {
      if (this.readError) throw new Error(`Lỗi đọc cổng Serial: ${this.readError.message || this.readError}`);
      const remaining = end - Date.now();
      if (remaining <= 0) throw new Error("Hết thời gian chờ bootloader phản hồi.");
      await sleep(Math.min(4, remaining));
    }
    return this.buffer.shift();
  }

  async readBytes(count, timeoutMs = 1000) {
    const out = [];
    const deadline = Date.now() + timeoutMs;
    for (let i = 0; i < count; i += 1) {
      out.push(await this.readByte(Math.max(1, deadline - Date.now())));
    }
    return out;
  }

  async write(bytes) {
    if (!this.writer) throw new Error("Cổng Serial chưa được mở.");
    await this.writer.write(Uint8Array.from(bytes));
  }

  flush() { this.buffer.length = 0; }

  async close() {
    try { await this.reader?.cancel(); } catch (_) {}
    try { await this.pumpPromise; } catch (_) {}
    try { this.reader?.releaseLock(); } catch (_) {}
    try { this.writer?.releaseLock(); } catch (_) {}
    this.reader = null;
    this.writer = null;
    try { if (this.port.readable || this.port.writable) await this.port.close(); } catch (_) {}
  }
}

/* =====================================================
   STK500v1 protocol
===================================================== */

async function expectOK(conn, timeoutMs = 1000) {
  const insync = await conn.readByte(timeoutMs);
  const status = await conn.readByte(timeoutMs);
  if (insync !== STK_INSYNC || status !== STK_OK) {
    throw new Error(`Bootloader AVR trả phản hồi không hợp lệ (0x${insync.toString(16)}, 0x${status.toString(16)}).`);
  }
}

/** Create one clean reset pulse. DTR is preferred; RTS is fallback for some USB-UART boards. */
async function pulseReset(port, signal, onStatus) {
  if (typeof port.setSignals !== "function") return false;
  try {
    // Giữ đường còn lại ở trạng thái nhả; không kéo DTR và RTS cùng lúc như bản cũ.
    await port.setSignals({ dataTerminalReady: false, requestToSend: false });
    await sleep(80);
    if (signal === "dtr") {
      await port.setSignals({ dataTerminalReady: true, requestToSend: false });
      await sleep(60);
      await port.setSignals({ dataTerminalReady: false, requestToSend: false });
    } else {
      await port.setSignals({ dataTerminalReady: false, requestToSend: true });
      await sleep(60);
      await port.setSignals({ dataTerminalReady: false, requestToSend: false });
    }
    // Bootloader AVR cần thời gian khởi tạo sau khi ATmega thoát reset.
    await sleep(350);
    onStatus?.(signal === "dtr"
      ? "↻ Đã phát xung reset DTR; chờ bootloader AVR khởi động..."
      : "↻ Đã thử xung reset RTS; chờ bootloader AVR khởi động...");
    return true;
  } catch (error) {
    onStatus?.(`⚠ Không điều khiển được tín hiệu reset ${signal.toUpperCase()}: ${error.message || error}`);
    return false;
  }
}

async function syncBootloader(conn, onStatus) {
  let lastError;
  // Một số Nano clone mất thêm thời gian sau reset hoặc phát dữ liệu khởi động trước STK_INSYNC.
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    conn.flush();
    await conn.write([CMD_GET_SYNC, CRC_EOP]);
    try {
      await expectOK(conn, 320);
      onStatus?.(`✅ Đã đồng bộ bootloader AVR (lần thử ${attempt}).`);
      return;
    } catch (error) {
      lastError = error;
      await sleep(55);
    }
  }
  const error = new Error(`AVR_SYNC_FAILED: Bootloader không trả lời STK500v1 sau 5 lần thử. ${lastError?.message || "Không có phản hồi."}`);
  error.code = "AVR_SYNC_FAILED";
  throw error;
}

async function readSignature(conn) {
  conn.flush();
  await conn.write([CMD_READ_SIGNATURE, CRC_EOP]);
  const insync = await conn.readByte(1200);
  const signature = await conn.readBytes(3, 1200);
  const status = await conn.readByte(1200);
  if (insync !== STK_INSYNC || status !== STK_OK) {
    throw new Error("Không đọc được chữ ký vi điều khiển qua bootloader AVR.");
  }
  return signature;
}

async function loadAddress(conn, byteAddress) {
  const wordAddress = byteAddress >>> 1;
  await conn.write([CMD_LOAD_ADDRESS, wordAddress & 0xff, (wordAddress >>> 8) & 0xff, CRC_EOP]);
  await expectOK(conn, 1200);
}

async function programPage(conn, data) {
  await conn.write([
    CMD_PROG_PAGE,
    (data.length >>> 8) & 0xff,
    data.length & 0xff,
    MEM_FLASH,
    ...data,
    CRC_EOP,
  ]);
  await expectOK(conn, 2500);
}

async function readPage(conn, size) {
  await conn.write([CMD_READ_PAGE, (size >>> 8) & 0xff, size & 0xff, MEM_FLASH, CRC_EOP]);
  const insync = await conn.readByte(1500);
  if (insync !== STK_INSYNC) throw new Error("Bootloader không xác nhận lệnh đọc Flash.");
  const data = await conn.readBytes(size, 2500);
  const status = await conn.readByte(1500);
  if (status !== STK_OK) throw new Error("Bootloader báo lỗi khi đọc lại Flash.");
  return data;
}

async function openAndSync(serialPort, flash, length, baudRate, resetMode, onStatus, manual = false) {
  const conn = new StkConnection(serialPort);
  await conn.open(baudRate);
  try {
    const portInfo = typeof serialPort.getInfo === "function" ? serialPort.getInfo() : {};
    const vendor = portInfo?.usbVendorId == null ? "" : ` VID 0x${portInfo.usbVendorId.toString(16).padStart(4, "0")}`;
    const product = portInfo?.usbProductId == null ? "" : ` PID 0x${portInfo.usbProductId.toString(16).padStart(4, "0")}`;
    onStatus?.(`🔌 Đã mở Serial ${baudRate} baud${vendor}${product}.`);

    if (manual) {
      const instruction = `Không thể tự reset Arduino qua DTR/RTS.\n\nGiữ nguyên cửa sổ này, nhấn rồi thả nút RESET trên Arduino Nano. Sau đó bấm OK ngay để phần mềm đồng bộ bootloader ở ${baudRate} baud.`;
      const confirmed = typeof window !== "undefined" && typeof window.confirm === "function"
        ? window.confirm(instruction)
        : false;
      if (!confirmed) {
        const error = new Error("Bạn đã hủy thao tác reset thủ công. Có thể thử lại hoặc kiểm tra tín hiệu Auto Reset.");
        error.code = "AVR_MANUAL_RESET_CANCELLED";
        throw error;
      }
      await sleep(220);
    } else {
      await pulseReset(serialPort, resetMode, onStatus);
    }

    await syncBootloader(conn, onStatus);
    const signature = await readSignature(conn);
    if (signature.some((byte, index) => byte !== ATMEGA328P_SIGNATURE[index])) {
      const actual = signature.map(byte => byte.toString(16).padStart(2, "0")).join(" ").toUpperCase();
      const error = new Error(`Sai chip: chữ ký nhận được ${actual}, cần ATmega328P (1E 95 0F). Hãy kiểm tra board đang chọn.`);
      error.code = "AVR_SIGNATURE_MISMATCH";
      throw error;
    }

    await conn.write([CMD_ENTER_PROGMODE, CRC_EOP]);
    await expectOK(conn, 1500);

    const pages = Math.ceil(length / PAGE_SIZE);
    onStatus?.(`⬆ Đang ghi Flash (0/${pages} trang)...`);
    for (let page = 0; page < pages; page += 1) {
      const address = page * PAGE_SIZE;
      await loadAddress(conn, address);
      await programPage(conn, flash.slice(address, address + PAGE_SIZE));
      if (page % 8 === 7 || page === pages - 1) {
        onStatus?.(`⬆ Đang ghi Flash (${page + 1}/${pages} trang)...`);
      }
    }

    onStatus?.("🔍 Đang đọc lại và xác minh dữ liệu Flash...");
    for (let page = 0; page < pages; page += 1) {
      const address = page * PAGE_SIZE;
      await loadAddress(conn, address);
      const readBack = await readPage(conn, PAGE_SIZE);
      const expected = flash.subarray(address, address + PAGE_SIZE);
      for (let index = 0; index < PAGE_SIZE; index += 1) {
        if (readBack[index] !== expected[index]) {
          const error = new Error(`Xác minh Flash thất bại tại địa chỉ 0x${(address + index).toString(16).toUpperCase()}.`);
          error.code = "AVR_VERIFY_FAILED";
          throw error;
        }
      }
    }

    await conn.write([CMD_LEAVE_PROGMODE, CRC_EOP]);
    await expectOK(conn, 1500);
    onStatus?.("✅ Bootloader đã thoát chế độ nạp; chương trình mới sẵn sàng chạy.");
    return true;
  } finally {
    await conn.close();
  }
}

function manualResetAvailable() {
  return typeof window !== "undefined" && typeof window.confirm === "function";
}

/** Upload HEX. Auto reset DTR → RTS, try both baud rates, then offer manual RESET once. */
export async function uploadHex(serialPort, hexText, onStatus, boardType = "nano", options = {}) {
  if (boardType === "esp32") {
    throw new Error("ESP32 sử dụng esp32RomUploader.js và gói Flash nhiều ảnh, không dùng Intel HEX.");
  }
  const profile = AVR_BOOTLOADER_PROFILES[boardType] || AVR_BOOTLOADER_PROFILES.nano;
  const { flash, length } = parseIntelHex(hexText, { bootloaderStart: profile.bootloaderStart });
  const baudRates = Array.isArray(options.baudRates) ? options.baudRates : profile.baudRates;
  let lastError = null;

  for (const baudRate of baudRates) {
    for (const resetMode of ["dtr", "rts"]) {
      try {
        onStatus?.(`🔄 Thử Auto Reset bằng ${resetMode.toUpperCase()} ở ${baudRate} baud...`);
        await openAndSync(serialPort, flash, length, baudRate, resetMode, onStatus, false);
        return;
      } catch (error) {
        lastError = error;
        if (error.code === "AVR_SIGNATURE_MISMATCH" || error.code === "AVR_VERIFY_FAILED") throw error;
        if (error.code !== "AVR_SYNC_FAILED") throw error;
        onStatus?.(`⚠ Chưa đồng bộ được ở ${baudRate} baud bằng ${resetMode.toUpperCase()}.`);
      }
    }
  }

  // Boards without an Auto Reset circuit need a timed manual RESET after the port is open.
  if (manualResetAvailable()) {
    const manualBaud = baudRates[0];
    onStatus?.("ℹ Không nhận được phản hồi Auto Reset. Chuyển sang hướng dẫn RESET thủ công...");
    try {
      await openAndSync(serialPort, flash, length, manualBaud, "manual", onStatus, true);
      return;
    } catch (error) {
      if (error.code === "AVR_MANUAL_RESET_CANCELLED") throw error;
      if (error.code !== "AVR_SYNC_FAILED") throw error;
      lastError = error;
    }
  }

  const detail = lastError?.message || "Không có phản hồi từ bootloader.";
  throw new Error(
    `Không đồng bộ được bootloader AVR. Đã thử ${baudRates.join(" / ")} baud và reset DTR/RTS. ` +
    `Kiểm tra cáp USB có truyền dữ liệu, đúng cổng COM, đóng Serial Monitor/ứng dụng đang chiếm cổng. ` +
    `Nếu Nano không có Auto Reset, nhấn RESET đúng lúc được yêu cầu. Chi tiết: ${detail}`
  );
}
