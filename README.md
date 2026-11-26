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

Nếu báo `GitHub Actions chưa được cấu hình`, kiểm tra các biến Netlify và deploy lại. Nếu báo 401/403, kiểm tra token, repository access và Actions Read/Write. Nếu báo 404, kiểm tra `GH_OWNER`, `GH_REPO`, tên workflow và việc workflow đã nằm trên default branch. Nếu báo run không thuộc workflow, phiên bản hiện tại xác minh cả `workflow_id`, sự kiện `workflow_dispatch` và đường dẫn workflow do GitHub trả về; đặt `GH_WORKFLOW_FILE` thành `ct-robot-build.yml` (chỉ tên file, không bắt buộc thêm `.github/workflows/`) và cập nhật file workflow trên nhánh `GH_REF`.

## 4. Cách dịch vụ hoạt động

1. Trình duyệt gửi mã C++ và FQBN đến Netlify Function.
2. Function kiểm tra FQBN trong danh sách cho phép, nén mã nguồn bằng gzip và gọi GitHub workflow_dispatch.
3. GitHub Actions khởi chạy runner, giải nén mã nguồn, xác định họ board và cài core tương ứng (AVR, ESP32 hoặc STM32).
4. Runner chạy `server/buildService.js` nội bộ và tái sử dụng `server/buildServer.js` để biên dịch bằng Arduino CLI.
5. Kết quả được ghi vào `build-result.json` và tải lên Actions Artifact tên `ct-build-result` (thời hạn tối đa 1 ngày).
6. Netlify Function lấy trạng thái workflow, tải artifact ZIP, trích xuất `build-result.json`, xóa artifact sau khi đọc và trả dữ liệu cho trình duyệt.
7. Trình duyệt gửi HEX/BIN đến bootloader ROM của board qua Web Serial.

GitHub workflow input có giới hạn tổng payload 65.535 ký tự. Function nén sketch trước khi gửi; nếu dữ liệu nén vượt 60.000 ký tự, API báo lỗi rõ ràng thay vì gửi yêu cầu chắc chắn thất bại. Mã nguồn thô được giới hạn 2 MB.

Mỗi yêu cầu build tạo một GitHub Actions workflow run độc lập. Workflow **không khai báo `concurrency` group chung**, vì vậy GitHub có thể cấp runner và chạy các yêu cầu biên dịch song song theo mặc định. Mỗi run có workspace, input, run ID và artifact riêng; Netlify dùng run ID đã ký HMAC để chỉ đọc kết quả của đúng tác vụ đó. GitHub vẫn áp dụng giới hạn runner đồng thời theo gói/tài khoản: tài liệu GitHub hiện liệt kê standard hosted runners tối đa 20 job đồng thời với gói Free, 40 với Pro, 60 với Team và 500 với Enterprise. Khi số yêu cầu vượt số runner khả dụng hoặc hết hạn mức sử dụng, GitHub có thể để run chờ trong scheduler; ứng dụng không tự đặt hàng đợi tuần tự. Mỗi job GitHub Actions có giới hạn 30 phút; bước biên dịch nội bộ có giới hạn 4 phút (thời gian cài toolchain có thể dài hơn).

## Chạy biên dịch song song cho nhiều người dùng

- Workflow `.github/workflows/ct-robot-build.yml` không khai báo `concurrency` ở cấp workflow hoặc job. Mặc định GitHub Actions cho phép nhiều lần chạy cùng workflow đồng thời.
- Mỗi lần Netlify gọi `workflow_dispatch` sẽ có run ID riêng. Mỗi run nhận mã nguồn/FQBN riêng, chạy trong runner workspace riêng và lưu artifact theo run; Netlify poll bằng run ID đã ký HMAC, tránh trả nhầm file giữa người dùng.
- GitHub Free standard hosted runners có giới hạn tối đa 20 job đồng thời theo tài liệu giới hạn GitHub hiện hành. Đây là giới hạn phía GitHub, không phải khóa của CT ROBOT EDU. Khi toàn bộ runner đang bận, tác vụ mới vẫn ở trạng thái queued cho đến khi GitHub cấp runner. Không có cách bảo đảm vô hạn người dùng đều bắt đầu cùng một thời điểm trên gói miễn phí.
- Nếu cần vượt 20 job đồng thời, cần tăng gói/giới hạn hoặc triển khai thêm self-hosted runners. Self-hosted runners không tính phí phút Actions theo GitHub, nhưng cần máy chủ/phần cứng và quản trị riêng.
- Các workflow run phải được giữ độc lập: không thêm lại `concurrency.group` chung; không đổi artifact/poll sang biến dùng chung; không xóa artifact của run khác.

## 5. Chi phí và hạn mức

- Netlify Free: vẫn dùng để lưu trữ website và chạy Function trong hạn mức gói Netlify.
- GitHub Actions: runner tiêu chuẩn cho repository công khai được miễn phí; với repository riêng tư, mức compute sử dụng được tính vào khoản included compute usage của gói và phần vượt mức có thể bị tính phí. GitHub Free hiện có tối đa 20 job runner tiêu chuẩn chạy đồng thời, nhưng số phút/compute và storage cần kiểm tra trực tiếp trong Billing vì chính sách giá có thể thay đổi.
- Actions Artifact được đặt thời hạn 1 ngày và Netlify Function cố gắng xóa ngay sau khi lấy kết quả.
- Không thuê VPS hoặc dịch vụ Docker host.

Nếu repository công khai, cần hiểu rằng metadata workflow và đầu vào dispatch có thể hiển thị với người có quyền xem repository. Vì vậy, khuyến nghị dùng repository riêng tư cho mã nguồn dự án và chương trình do người dùng tạo.

## 6. Bảo mật và vận hành

- Token GitHub chỉ nằm trong biến môi trường Netlify Function (`GH_ACTIONS_TOKEN`), không đưa vào frontend.
- Fine-grained token chỉ cấp Actions Read/Write trên đúng một repository.
- Workflow chỉ cấp `contents: read` cho `GITHUB_TOKEN`, checkout tắt `persist-credentials`, không truyền Netlify token vào runner.
- FQBN được đối chiếu allowlist trước khi dispatch; code được gửi dưới dạng input, không chèn trực tiếp vào câu lệnh shell.
- Runner không truy cập cổng USB/COM của người dùng; việc nạp chỉ xảy ra trong trình duyệt.
- Mỗi yêu cầu biên dịch chạy như một workflow run độc lập, không dùng concurrency group chung. Có thể chạy song song trong giới hạn runner còn trống của GitHub; số vượt hạn mức sẽ chờ ở scheduler GitHub. Netlify không khóa toàn cục hoặc từ chối chỉ vì người khác đang build. Nếu website công khai có lượng truy cập lớn, cần bổ sung CAPTCHA/identity hoặc rate limiting bền vững.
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

## Nạp lại chương trình khi không có Internet (Offline)

Phiên bản này lưu file firmware đã biên dịch thành công trong IndexedDB của trình duyệt. Cache được khóa theo **toàn bộ mã nguồn C++ sinh ra + FQBN của board**; vì vậy chỉ dùng lại file HEX/BIN khi chương trình và cấu hình board khớp chính xác.

Cách sử dụng:
1. Khi còn Internet, mở CT ROBOT EDU và biên dịch/nạp thành công ít nhất một lần cho từng board/chương trình cần dùng offline.
2. Trình duyệt tự lưu artifact và đăng ký Service Worker để cache ứng dụng cùng các tài nguyên cùng nguồn sau lần truy cập đầu.
3. Khi mất Internet, mở lại website đã được cache (hoặc giữ tab ứng dụng đang mở), chọn đúng board và nhấn Nạp. Ứng dụng lấy artifact đã lưu và nạp qua Web Serial; GitHub Actions không được gọi.
4. Nếu thay đổi chương trình hoặc FQBN, cần kết nối Internet và build một lần để tạo cache mới.

Giới hạn: GitHub Actions vẫn là nơi biên dịch C++ ở lần đầu. Không thể biên dịch source C++ mới hoàn toàn offline với toolchain này nếu chưa có một toolchain cục bộ hoặc WebAssembly. Nạp qua USB sau khi có artifact thì không cần Internet.

## Cải thiện nạp Arduino Nano/UNO offline

Bộ nạp AVR hiện thực hiện các bước:
- Chọn baudrate theo board: Nano mới 115200; Nano bootloader cũ 57600; có thử tốc độ còn lại để tương thích clone.
- Phát xung reset DTR riêng, sau đó thử RTS riêng; không kéo cả hai đường đồng thời.
- Chờ bootloader khởi động, đồng bộ STK500v1 nhiều lần, đọc chữ ký ATmega328P.
- Ghi theo trang Flash và đọc lại từng trang để xác minh.
- Nếu Auto Reset không hoạt động, yêu cầu người dùng nhấn/thả RESET đúng thời điểm rồi thử đồng bộ thủ công.
- Nhật ký hiển thị baudrate, VID/PID USB nếu trình duyệt cung cấp và bước đang chạy.

Yêu cầu: dùng Chrome/Edge trên máy tính, website HTTPS hoặc localhost, cáp USB dữ liệu và đóng Serial Monitor/ứng dụng khác đang chiếm cổng COM. Web Serial không thể vượt qua driver/USB-UART bị lỗi hoặc bootloader đã hỏng.

### Chạy offline bằng bản local preview

Nếu muốn **biên dịch source mới khi hoàn toàn không có Internet**, máy tính cần được chuẩn bị toolchain từ trước:
1. Khi còn Internet, chạy `npm ci` để cài các thư viện giao diện.
2. Cài Arduino CLI và core AVR một lần (ví dụ: `arduino-cli core update-index` và `arduino-cli core install arduino:avr`). Với ESP32/STM32 cần cài thêm core tương ứng và đúng phiên bản mà dự án sử dụng.
3. Khởi động `CHAY_CT_ROBOT_EDU.bat` (Windows) hoặc `CHAY_CT_ROBOT_EDU.sh` (Linux/macOS). Vite middleware gọi Arduino CLI cục bộ nên có thể biên dịch offline nếu core/thư viện đã có trong máy.
4. Nạp bằng Web Serial không cần Internet. Dùng Chrome/Edge và mở `http://127.0.0.1:5173`.

Nếu không cài toolchain local, chế độ offline của bản Netlify chỉ nạp lại artifact đã được build và lưu trước đó; không thể tạo firmware mới từ source C++ chỉ bằng trình duyệt.
