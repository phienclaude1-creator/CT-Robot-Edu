import { uploadHex } from "../uploader.js";
import { uploadEsp32Images } from "./esp32RomUploader.js";
import { uploadStm32Binary } from "./stm32RomUploader.js";

function decodeBase64(value) {
  if (typeof value !== "string" || !value) throw new Error("Dịch vụ biên dịch không trả về dữ liệu firmware.");
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

/** Select the correct factory bootloader protocol for the active hardware profile. */
export async function uploadCompiledProgram(port, build, profile, { onLog = () => {}, onProgress = () => {} } = {}) {
  if (!port) throw new Error("Chưa chọn cổng USB của mạch.");
  if (!profile?.platform) throw new Error("Board chưa có cấu hình nạp hợp lệ.");

  if (profile.platform === "avr") {
    if (build.format !== "hex" || typeof build.artifact !== "string") {
      throw new Error("Bản build Arduino AVR không có file Intel HEX.");
    }
    const avrType = profile.id === "arduino-nano-old-bootloader" ? "nano-old" : profile.id;
    return uploadHex(port, build.artifact, onLog, avrType);
  }

  if (profile.platform === "esp32") {
    if (build.format !== "esp32-flash" || !build.artifacts?.length) {
      throw new Error("Bản build ESP32 thiếu bộ ảnh Flash. Cần bootloader, partition table, boot_app0 và ứng dụng.");
    }
    return uploadEsp32Images(port, build, { onLog, onProgress, boardName: profile.name });
  }

  if (profile.platform === "stm32") {
    if (build.format !== "bin") throw new Error("Bản build STM32 không có file BIN.");
    const image = decodeBase64(build.artifact);
    return uploadStm32Binary(port, image, {
      onLog,
      onProgress,
      boardName: profile.name,
      address: build.address ?? 0x08000000,
      autoBoot: Boolean(profile.bootloader?.autoBoot),
      bootSignals: profile.bootloader?.signals || null,
      manualEntry: profile.bootloader?.manualEntry,
    });
  }

  throw new Error(`Chưa có bộ nạp bootloader gốc cho nền tảng ${profile.platform}.`);
}
