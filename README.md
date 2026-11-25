# CT ROBOT EDU – lập trình mạch qua website

CT ROBOT EDU là ứng dụng Blockly chạy trên trình duyệt. Người dùng chọn board, tạo chương trình bằng các khối lệnh, sau đó bấm **Nạp chương trình**. Luồng nạp mới sử dụng bootloader gốc của vi điều khiển; không yêu cầu người dùng cài firmware CT ROBOT EDU, MicroPython, Arduino IDE, Arduino CLI hoặc chương trình cầu nối trên máy tính.

## 1. Kiến trúc triển khai miễn phí

- **Frontend:** Netlify (React, Blockly, Vite).
- **Build API:** Netlify Function `/.netlify/functions/compile` xác thực yêu cầu, nén mã nguồn và kích hoạt GitHub Actions.
- **Build runner:** GitHub Actions cài Arduino CLI và chỉ cài core tương ứng với board đang chọn. Runner biên dịch sketch, tạo HEX/BIN/ESP32 flash images, tải kết quả lên Actions Artifact.
- **Trả kết quả:** Netlify Function kiểm tra trạng thái workflow, tải `build-result.json` từ artifact, xóa artifact sau khi lấy và trả kết quả cho trình duyệt.
- **Nạp:** Chrome/Edge sử dụng Web Serial để giao tiếp trực tiếp với cổng USB/COM của board.

Không cần Docker host, VPS hay máy chủ build luôn bật. GitHub runner chỉ chạy khi có yêu cầu biên dịch. GitHub Actions có hạn mức sử dụng theo loại repository và gói GitHub; xem phần chi phí bên dưới.

## 2. Board và phương thức nạp

| Board | FQBN | Bootloader / giao thức | Tự động vào chế độ nạp |
|---|---|---|---|
| Arduino UNO R3 | `arduino:avr:uno` | Optiboot / STK500v1 | Có, nếu USB-UART có auto-reset DTR |
| Arduino Nano Classic | `arduino:avr:nano:cpu=atmega328` | STK500v1 | Có điều kiện, tùy USB-UART và DTR |
| Arduino Nano bootloader cũ | `arduino:avr:nano:cpu=atmega328old` | STK500v1 | Có điều kiện; dùng baudrate bootloader cũ |
| ESP32 DevKit V1 | `esp32:esp32:esp32` | ROM UART bootloader / SLIP | Có điều kiện, tùy mạch auto-reset EN/BOOT |
| ESP32-S3 Dev Module | `esp32:esp32:esp32s3` | ROM download bootloader / SLIP | Có điều kiện, tùy USB native/USB-UART và board |
| STM32 Blue Pill | `STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8` | System ROM USART / AN3155 | Thường cần BOOT0 + RESET thủ công hoặc mạch Auto-Boot |
| STM32 Black Pill | `STMicroelectronics:stm32:GenF4:pnum=BLACKPILL_F411CE` | System ROM USART / AN3155 | Thường cần BOOT0 + RESET thủ công hoặc mạch Auto-Boot |
| NUCLEO-F401RE | `STMicroelectronics:stm32:Nucleo_64:pnum=NUCLEO_F401RE` | System ROM USART / AN3155 qua UART được hỗ trợ | Cần đấu đúng UART/BOOT0; ST-LINK VCP không mặc định là ROM bootloader |

**Giới hạn phần cứng:** “Không cần cài firmware CT EDU” không có nghĩa mọi board đều nạp được chỉ bằng một nút. Một số board phổ thông cần thao tác BOOT/RESET hoặc USB-UART có DTR/RTS được nối đúng. Lần đầu vào website, Chrome/Edge yêu cầu chọn cổng và cấp quyền USB. Trình duyệt cần hỗ trợ Web Serial và website phải chạy qua HTTPS. Trên Windows, hệ điều hành vẫn cần nhận đúng USB-UART (CH340/CP210x/FTDI); driver thiết bị có thể cần được cài riêng.

### Cảnh báo riêng STM32

- Blue Pill thường dùng USB-UART 3,3 V nối USART1 (PA9/PA10).
- Black Pill phải dùng cổng UART/USB được hỗ trợ bởi ROM bootloader của đúng chip và board revision.
- Nucleo-F401RE cần đấu đúng UART đến USART hỗ trợ trong ROM bootloader; cổng ST-LINK Virtual COM không tự động trở thành ROM USART.
- Luồng STM32 hiện dùng Mass Erase trước khi ghi. Toàn bộ Flash người dùng (bao gồm dữ liệu người dùng lưu trong Flash/EEPROM giả lập) sẽ bị xóa; System Memory chứa ROM bootloader của chip không bị xóa.

## 3. Cài đặt miễn phí GitHub Actions + Netlify

Quản trị viên chỉ cần cấu hình một lần. Những người sử dụng website không cần tài khoản GitHub và không phải cài công cụ build trên máy tính.

### Bước 1 – Tạo repository GitHub

1. Tạo repository GitHub cho CT ROBOT EDU. **Khuyến nghị chọn Private** để source chương trình người dùng và workflow run không bị công khai.
2. Giải nén toàn bộ ZIP dự án và đẩy tất cả file lên repository.
3. Đặt nhánh mặc định của repository, ví dụ `main`.
4. Đảm bảo file `.github/workflows/ct-robot-build.yml` có mặt trên nhánh mặc định. GitHub chỉ nhận `workflow_dispatch` khi workflow đã tồn tại trên default branch.
5. Commit và push mã nguồn trước khi cấu hình Netlify.

### Bước 2 – Tạo Fine-grained Personal Access Token

Trong GitHub, mở **Settings → Developer settings → Personal access tokens → Fine-grained tokens** và tạo token:

- Resource owner: tài khoản hoặc tổ chức sở hữu repository.
- Repository access: chỉ chọn repository CT ROBOT EDU.
- Repository permissions: **Actions – Read and write**.
- Không cấp quyền Contents write, Administration hoặc quyền không cần thiết.

Sao chép token ngay sau khi tạo. Không đưa token vào source code, file `.env` được commit, biến `VITE_*` hoặc giao diện trình duyệt.

### Bước 3 – Cấu hình biến môi trường Netlify

Trong **Netlify → Site configuration → Environment variables**, thêm:

| Tên biến | Giá trị |
|---|---|
| `GH_ACTIONS_TOKEN` | Fine-grained token vừa tạo |
| `GH_OWNER` | Tên tài khoản hoặc tổ chức GitHub sở hữu repository |
| `GH_REPO` | Tên repository, không có `.git` |
| `GH_WORKFLOW_FILE` | `ct-robot-build.yml` |
| `GH_REF` | Tên nhánh mặc định, ví dụ `main` |
| `CT_BUILD_ALLOWED_ORIGIN` | (Tùy chọn) Origin website, ví dụ `https://ten-site.netlify.app` |

`CT_BUILD_ALLOWED_ORIGIN` chỉ là lớp kiểm tra Origin cơ bản; không thay thế xác thực/rate limit phía máy chủ. Token GitHub phải chỉ được lưu tại Netlify Functions.

Sau khi lưu biến môi trường, chạy **Deploy site → Clear cache and deploy site** (hoặc deploy lại) để Functions nhận cấu hình mới.

### Bước 4 – Kiểm tra

1. Mở website bằng Chrome hoặc Edge.
2. Chọn Arduino UNO/Nano, tạo chương trình LED nhấp nháy và nhấn **Nạp chương trình**.
3. Chọn cổng USB/COM khi trình duyệt yêu cầu.
4. Mở tab **Actions** trong repository GitHub để theo dõi workflow `CT ROBOT EDU - Compile sketch`.
5. Khi workflow hoàn tất, Netlify tự lấy file build và trình duyệt nạp qua USB.
6. Sau đó thử ESP32 và STM32 trên đúng board thật, dây nối và chế độ BOOT được hướng dẫn.

Nếu báo `GitHub Actions chưa được cấu hình`, kiểm tra các biến Netlify và deploy lại. Nếu báo 401/403, kiểm tra token, repository access và Actions Read/Write. Nếu báo 404, kiểm tra `GH_OWNER`, `GH_REPO`, tên workflow và việc workflow đã nằm trên default branch.

## 4. Cách dịch vụ hoạt động

1. Trình duyệt gửi mã C++ và FQBN đến Netlify Function.
2. Function kiểm tra FQBN trong danh sách cho phép, nén mã nguồn bằng gzip và gọi GitHub workflow_dispatch.
3. GitHub Actions khởi chạy runner, giải nén mã nguồn, xác định họ board và cài core tương ứng (AVR, ESP32 hoặc STM32).
4. Runner chạy `server/buildService.js` nội bộ và tái sử dụng `server/buildServer.js` để biên dịch bằng Arduino CLI.
5. Kết quả được ghi vào `build-result.json` và tải lên Actions Artifact tên `ct-build-result` (thời hạn tối đa 1 ngày).
6. Netlify Function lấy trạng thái workflow, tải artifact ZIP, trích xuất `build-result.json`, xóa artifact sau khi đọc và trả dữ liệu cho trình duyệt.
7. Trình duyệt gửi HEX/BIN đến bootloader ROM của board qua Web Serial.

GitHub workflow input có giới hạn tổng payload 65.535 ký tự. Function nén sketch trước khi gửi; nếu dữ liệu nén vượt 60.000 ký tự, API báo lỗi rõ ràng thay vì gửi yêu cầu chắc chắn thất bại. Mã nguồn thô được giới hạn 2 MB.

Dịch vụ chỉ cho phép một build đang chờ/chạy trong cùng workflow để hạn chế tranh chấp runner Free. Nếu đang có build khác, website trả thông báo yêu cầu thử lại sau. Mỗi job GitHub Actions có giới hạn 30 phút; bước biên dịch nội bộ có giới hạn 4 phút (thời gian cài toolchain có thể dài hơn và được GitHub tính vào phút sử dụng).

## 5. Chi phí và hạn mức

- Netlify Free: vẫn dùng để lưu trữ website và chạy Function trong hạn mức gói Netlify.
- GitHub Actions: runner tiêu chuẩn cho repository công khai được miễn phí; gói GitHub Free hiện có hạn mức 2.000 phút/tháng cho repository riêng tư. Hạn mức và chính sách có thể thay đổi; quản trị viên cần theo dõi trang Billing/Actions usage trong GitHub.
- Actions Artifact được đặt thời hạn 1 ngày và Netlify Function cố gắng xóa ngay sau khi lấy kết quả.
- Không thuê VPS hoặc dịch vụ Docker host.

Nếu repository công khai, cần hiểu rằng metadata workflow và đầu vào dispatch có thể hiển thị với người có quyền xem repository. Vì vậy, khuyến nghị dùng repository riêng tư cho mã nguồn dự án và chương trình do người dùng tạo.

## 6. Bảo mật và vận hành

- Token GitHub chỉ nằm trong biến môi trường Netlify Function (`GH_ACTIONS_TOKEN`), không đưa vào frontend.
- Fine-grained token chỉ cấp Actions Read/Write trên đúng một repository.
- Workflow chỉ cấp `contents: read` cho `GITHUB_TOKEN`, checkout tắt `persist-credentials`, không truyền Netlify token vào runner.
- FQBN được đối chiếu allowlist trước khi dispatch; code được gửi dưới dạng input, không chèn trực tiếp vào câu lệnh shell.
- Runner không truy cập cổng USB/COM của người dùng; việc nạp chỉ xảy ra trong trình duyệt.
- API kiểm tra các run đang queued/in-progress để hạn chế nhiều build đồng thời. Đây là giới hạn vận hành cơ bản, không phải hệ thống chống DDoS; nếu website công khai có lượng truy cập lớn, cần bổ sung CAPTCHA/identity hoặc rate limiting bền vững.
- Build result artifact được xóa sau khi lấy nếu API GitHub cho phép; nếu xóa thất bại, artifact tự hết hạn sau 1 ngày.

## 7. Cấu trúc các phần liên quan

- `.github/workflows/ct-robot-build.yml`: workflow biên dịch GitHub Actions.
- `netlify/functions/compile.mjs`: API khởi chạy workflow, polling và tải artifact.
- `scripts/run-github-build.mjs`: chạy build service nội bộ trên GitHub runner và ghi `build-result.json`.
- `server/buildServer.js`: biên dịch sketch, đóng gói HEX/BIN/ESP32 flash images.
- `server/buildService.js`: API job nội bộ chỉ chạy tạm trong GitHub runner hoặc trong môi trường phát triển.
- `src/compiler.js`: gọi Netlify Function, theo dõi workflow và lấy kết quả.
- `src/firmware/serialTransport.js`: Web Serial transport.
- `src/firmware/esp32RomUploader.js`: giao thức ROM ESP32 qua SLIP.
- `src/firmware/stm32RomUploader.js`: giao thức STM32 ROM USART theo AN3155.
- `src/uploader.js`: STK500v1 cho Arduino UNO/Nano AVR.
- `src/firmware/uploadManager.js`: điều phối bộ nạp theo nền tảng board.

## 8. Chạy phát triển và kiểm thử

```bash
npm ci
npm test
npm run dev
```

Trong môi trường phát triển, Vite cung cấp `/api/compile` dạng NDJSON; máy phát triển cần tự cài Arduino CLI và các core tương ứng. Production dùng Netlify Function + GitHub Actions, không dùng dịch vụ Docker riêng.

Build frontend:

```bash
npm run build
```

## 9. Giới hạn kiểm thử

Kiểm thử tự động có thể xác minh API dispatch/polling, nén mã nguồn, parser artifact ZIP, parser bootloader và build frontend. Không thể xác minh thay cho board thật các điều kiện điện/USB như DTR/RTS, chân BOOT0, nguồn 3,3 V, dây TX/RX, phiên bản ROM bootloader, hoặc reset trên từng clone. Trước khi phát hành chính thức cần thử trực tiếp từng mẫu board trong bảng.
