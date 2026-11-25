/* =====================================================
   NẠP CODE QUA USB - Arduino Nano/UNO & ESP32 DevKit V1
   Dùng Web Serial API (Chrome / Edge)
===================================================== */

const PAGE_SIZE = 128;            // ATmega328P: 128 byte / trang
const FLASH_SIZE = 32 * 1024;     // 32 KB flash
const OPTIBOOT_START = 0x7e00;   // UNO / Nano Optiboot (512 byte)
const OLD_NANO_START = 0x7800;   // Nano bootloader cũ (2 KB)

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

/* =====================================================
   INTEL HEX → mảng byte flash (Cho AVR)
===================================================== */

export function parseIntelHex(text, { flashSize = FLASH_SIZE, bootloaderStart = OPTIBOOT_START } = {}) {
  const flash = new Uint8Array(flashSize).fill(0xff);
  let base = 0;
  let length = 0;
  let hasData = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line[0] !== ":") {
      throw new Error("File .hex không hợp lệ");
    }

    const bytes = [];
    for (let i = 1; i + 1 < line.length; i += 2) {
      const value = parseInt(line.substr(i, 2), 16);
      if (Number.isNaN(value)) throw new Error("File .hex có ký tự lạ");
      bytes.push(value);
    }

    const count = bytes[0];
    const address = (bytes[1] << 8) | bytes[2];
    const type = bytes[3];
    const data = bytes.slice(4, 4 + count);

    const checksum = bytes.reduce((sum, b) => sum + b, 0) & 0xff;
    if (checksum !== 0 || data.length !== count) {
      throw new Error("Sai checksum trong file .hex");
    }

    if (type === 0x00) {
      for (let i = 0; i < count; i++) {
        const addr = base + address + i;
        if (addr >= flashSize) {
          throw new Error(`Chương trình vượt quá Flash (${flashSize} byte).`);
        }
        flash[addr] = data[i];
        length = Math.max(length, addr + 1);
      }
      hasData = true;
    } else if (type === 0x01) {
      break; // end of file
    } else if (type === 0x02) {
      base = ((data[0] << 8) | data[1]) << 4;
    } else if (type === 0x04) {
      base = ((data[0] << 8) | data[1]) << 16;
    } else if (type !== 0x03 && type !== 0x05) {
      throw new Error(`Loại bản ghi .hex không hỗ trợ: ${type}`);
    }
  }

  if (!hasData) throw new Error("File .hex rỗng");
  if (length > bootloaderStart) {
    throw new Error("Chương trình đè lên bootloader");
  }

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
  }

  async open(baudRate) {
    await this.port.open({ baudRate });
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    this.pump();
  }

  pump() {
    (async () => {
      try {
        while (true) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value) for (const b of value) this.buffer.push(b);
        }
      } catch (_) {
        // cổng đã đóng
      }
    })();
  }

  async readByte(timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (this.buffer.length === 0) {
      if (Date.now() > end) throw new Error("Hết thời gian chờ phản hồi");
      await sleep(2);
    }
    return this.buffer.shift();
  }

  async readBytes(count, timeoutMs) {
    const out = [];
    for (let i = 0; i < count; i++) out.push(await this.readByte(timeoutMs));
    return out;
  }

  async write(bytes) {
    await this.writer.write(new Uint8Array(bytes));
  }

  flush() {
    this.buffer.length = 0;
  }

  async close() {
    try { await this.reader?.cancel(); } catch (_) {}
    try { this.reader?.releaseLock(); } catch (_) {}
    try { this.writer?.releaseLock(); } catch (_) {}
    this.reader = null;
    this.writer = null;
    await this.port.close();
  }
}

/* =====================================================
   Lệnh STK500 (Dành cho AVR / Nano / UNO)
===================================================== */

async function expectOK(conn, timeoutMs = 1000) {
  const insync = await conn.readByte(timeoutMs);
  const ok = await conn.readByte(timeoutMs);
  if (insync !== STK_INSYNC || ok !== STK_OK) {
    throw new Error("Bootloader từ chối lệnh");
  }
}

async function resetBoard(port, onStatus) {
  try {
    await port.setSignals({ dataTerminalReady: false, requestToSend: false });
    await sleep(50);
    await port.setSignals({ dataTerminalReady: true, requestToSend: true });
    await sleep(100);
    return true;
  } catch (_) {
    onStatus?.("Bộ USB-UART không hỗ trợ tín hiệu reset tự động; hãy nhấn RESET trên Arduino khi phần mềm đang đồng bộ.");
    return false;
  }
}

async function syncBootloader(conn) {
  for (let attempt = 0; attempt < 20; attempt++) {
    conn.flush();
    await conn.write([CMD_GET_SYNC, CRC_EOP]);
    try {
      await expectOK(conn, 300);
      return;
    } catch (_) {}
  }
  throw new Error("Không đồng bộ được bootloader AVR. Kiểm tra cáp USB, đúng cổng COM, đúng board/bootloader; nếu board không tự reset, nhấn RESET ngay khi phần mềm bắt đầu kết nối.");
}

async function readSignature(conn) {
  conn.flush();
  await conn.write([CMD_READ_SIGNATURE, CRC_EOP]);
  const insync = await conn.readByte(1000);
  const sig = await conn.readBytes(3, 1000);
  const ok = await conn.readByte(1000);
  if (insync !== STK_INSYNC || ok !== STK_OK) throw new Error("Không đọc được chip");
  return sig;
}

async function loadAddress(conn, byteAddress) {
  const word = byteAddress >> 1;
  await conn.write([CMD_LOAD_ADDRESS, word & 0xff, (word >> 8) & 0xff, CRC_EOP]);
  await expectOK(conn);
}

async function programPage(conn, data) {
  await conn.write([
    CMD_PROG_PAGE,
    (data.length >> 8) & 0xff,
    data.length & 0xff,
    MEM_FLASH,
    ...data,
    CRC_EOP,
  ]);
  await expectOK(conn, 2000);
}

async function readPage(conn, size) {
  await conn.write([CMD_READ_PAGE, (size >> 8) & 0xff, size & 0xff, MEM_FLASH, CRC_EOP]);
  const insync = await conn.readByte(1000);
  if (insync !== STK_INSYNC) throw new Error("Đọc trang thất bại");
  const data = await conn.readBytes(size, 2000);
  const ok = await conn.readByte(1000);
  if (ok !== STK_OK) throw new Error("Đọc trang thất bại");
  return data;
}

async function uploadAVROnce(serialPort, flash, length, baudRate, onStatus) {
  const conn = new StkConnection(serialPort);
  await conn.open(baudRate);

  try {
    await resetBoard(serialPort, onStatus);
    await syncBootloader(conn);

    const sig = await readSignature(conn);
    if (sig.some((b, i) => b !== ATMEGA328P_SIGNATURE[i])) {
      throw new Error("Chip không phải ATmega328P. Hãy chọn đúng bo mạch.");
    }

    await conn.write([CMD_ENTER_PROGMODE, CRC_EOP]);
    await expectOK(conn);

    const pages = Math.ceil(length / PAGE_SIZE);
    onStatus?.(`⬆ Đang ghi flash (0/${pages} trang)...`);
    for (let p = 0; p < pages; p++) {
      const address = p * PAGE_SIZE;
      await loadAddress(conn, address);
      await programPage(conn, flash.slice(address, address + PAGE_SIZE));
      if (p % 8 === 7 || p === pages - 1) {
        onStatus?.(`⬆ Đang ghi flash (${p + 1}/${pages} trang)...`);
      }
    }

    onStatus?.("🔍 Đang kiểm tra...");
    for (let p = 0; p < pages; p++) {
      const address = p * PAGE_SIZE;
      await loadAddress(conn, address);
      const readBack = await readPage(conn, PAGE_SIZE);
      for (let i = 0; i < PAGE_SIZE; i++) {
        if (readBack[i] !== flash[address + i]) {
          throw new Error(`Kiểm tra thất bại tại địa chỉ 0x${(address + i).toString(16)}`);
        }
      }
    }

    await conn.write([CMD_LEAVE_PROGMODE, CRC_EOP]);
    await expectOK(conn);
  } finally {
    await conn.close();
  }
}

/* =====================================================
   HÀM ĐIỀU HƯỚNG CHUNG CHO CÁC LOẠI BOARD
==================================================== */

export async function uploadHex(serialPort, hexText, onStatus, boardType = "nano") {
  if (boardType === "esp32") {
    throw new Error("ESP32 hiện sử dụng esp32RomUploader.js và gói Flash nhiều ảnh, không dùng Intel HEX.");
  }

  // Nano bootloader cũ chiếm 2 KB; UNO / Optiboot chiếm 512 byte.
  const oldNano = boardType === "nano-old" || boardType === "arduino-nano-old-bootloader";
  const { flash, length } = parseIntelHex(hexText, { bootloaderStart: oldNano ? OLD_NANO_START : OPTIBOOT_START });

  let lastError = null;
  const baudRates = oldNano ? [57600, 115200] : [115200, 57600];
  for (const baudRate of baudRates) {
    try {
      onStatus?.(`🔌 Đang kết nối (${baudRate} baud)...`);
      await uploadAVROnce(serialPort, flash, length, baudRate, onStatus);
      return;
    } catch (error) {
      lastError = error;
      if (/ATmega328P|Kiểm tra thất bại|quá lớn|đè lên/.test(error.message)) break;
    }
  }

  throw lastError || new Error("Nạp thất bại");
}

