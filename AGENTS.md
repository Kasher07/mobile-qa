# mobile-qa

Repo công khai `Kasher07/mobile-qa` chạy GitHub Actions để kiểm tra web và ứng dụng di động.
Dùng Node.js 22 trở lên, cài bằng `npm ci`. Kiểm tra tài khoản `gh` là `Kasher07` trước khi gọi Actions.

## Mã nguồn

- `bin/mobile-qa.mjs` chụp trang web trên Safari của iOS Simulator và Chrome của Android Emulator.
- `bin/app-qa.mjs` chạy Maestro. Sau preflight, cùng một lệnh thực hiện ba giai đoạn
  `dispatch` (gửi yêu cầu), `wait` (chờ runner), `collect` (tải và tổng hợp kết quả).
  `phaseClock` trong `bin/app-qa-phases.mjs` đo từng giai đoạn. Không có ba lệnh CLI riêng.
- Mã thoát 0 là đạt, 1 là có lỗi được phát hiện, 2 là đầu vào sai hoặc thiếu kết luận.
  Riêng app-qa dùng 75 khi dịch vụ hoặc runner không sẵn sàng. Không tính 75 là đạt.
- `runner/` chứa mã chạy trên máy CI và bộ đọc kịch bản `flows.mjs`.
- Trên Windows, giữ LF cho mọi file `.sh` theo `.gitattributes`. CRLF làm hỏng script Bash trên runner. Kiểm tra bằng `git ls-files --eol runner/*.sh`.

## Kiểm tra và phát hành

- Check (cổng duy nhất): `npm run check` = `node --check` mọi file .mjs + bộ lõi `checks/core.test.mjs` (8 test, dưới 1 s) + `bash -n` mọi runner/*.sh. Cần Node 22 và Bash.
- Phát hành: `npm run ship` = check, rồi smoke `checks/smoke.mjs` (chạy thật CLI, offline, chỉ đọc), rồi `git push origin HEAD:main`. Không có deploy; smoke đỏ thì không push (tương đương rollback).
- `checks/` được bảo vệ: không sửa test/smoke cho qua; việc sửa đó là commit riêng có lý do.
- Hành vi thật của runner chỉ thấy trên GitHub: sau khi đổi runner, chạy một lần `kit-heavy run -- node bin/mobile-qa.mjs <url công khai>`.

## An toàn

- Chỉ đưa URL và dữ liệu công khai vào luồng công khai. Không ghi token, cookie hay thông tin cá nhân vào input hoặc log.
- Với trang riêng, dùng `kit-qa exec <site> -- node bin/mobile-qa.mjs --private <path>` theo README.
- Xin phép chủ dự án trước khi ghi hoặc xóa dữ liệu thật, gửi tin, phát sinh chi phí,
  đổi DNS, cấp quyền hoặc gửi bản ứng dụng lên cửa hàng. Không tự bật `--allow-writes`.
