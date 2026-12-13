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
  `test/` chứa kiểm thử Node, `examples/` chứa kịch bản JSON, `docs/fixtures/` chứa trang mẫu.
- Trên Windows, giữ LF cho mọi file `.sh` theo `.gitattributes`. CRLF làm sai ranh giới
  hàm Bash mà test iOS trích xuất. Kiểm tra bằng `git ls-files --eol runner/*.sh`.

## Kiểm tra và phát hành

Chạy từ thư mục gốc. Bọc bộ test, E2E, trình duyệt và phát hành bằng `kit-heavy`.
Ví dụ trong PowerShell dùng `& C:/Users/baotr/.claude/tools/kit-heavy/kit-heavy.cmd run --label mobile-qa:nightly -- npm.cmd run nightly`.

| Lệnh | Phạm vi |
| --- | --- |
| `npm run check` | Kiểm tra cú pháp JS trong bin, runner, scripts và shell trong runner nếu có Bash. |
| `npm run verify:changed` | Chạy check rồi chọn test theo thay đổi so với origin/main, kể cả file mới. Đổi package, lockfile, .gitattributes hoặc workflow thì chạy cả bộ. |
| `npm test` | Chạy test/*.test.mjs bằng Node. |
| `npm run e2e` | Dùng HTTP nội bộ để kiểm tra hai trang mẫu, CLI và các kịch bản JSON, không gọi GitHub. |
| `npm run nightly` | Chạy lần lượt check, test và e2e. |
| `npm run ship -- --dry-run` | Yêu cầu cây làm việc sạch, chạy check và test rồi in lệnh push. |
| `npm run ship` | Cùng điều kiện trên, sau đó chạy git push origin HEAD:main. |

Push lên main kích hoạt `.github/workflows/test.yml`. Repo không có bước triển khai riêng.

## An toàn

- Chỉ đưa URL và dữ liệu công khai vào luồng công khai. Không ghi token, cookie hay thông tin cá nhân vào input hoặc log.
- Với trang riêng, dùng `kit-qa exec <site> -- node bin/mobile-qa.mjs --private <path>` theo README.
- Xin phép chủ dự án trước khi ghi hoặc xóa dữ liệu thật, gửi tin, phát sinh chi phí,
  đổi DNS, cấp quyền hoặc gửi bản ứng dụng lên cửa hàng. Không tự bật `--allow-writes`.
