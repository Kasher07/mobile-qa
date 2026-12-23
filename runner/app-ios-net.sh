#!/usr/bin/env bash
# Exit 0 once a request from inside the simulator gets an answer. On a fresh simulator the certificate check (trustd) can hang
# for minutes; every request of the app then times out and a good app looks broken.
set -uo pipefail
UDID="$1"; BIN="${RUNNER_TEMP:-/tmp}/net-probe"
cat > "$BIN.m" <<'EOF'
#import <Foundation/Foundation.h>
int main(int argc, char **argv) {
  __block BOOL answered = NO;
  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  NSURLRequest *request = [NSURLRequest requestWithURL:[NSURL URLWithString:@(argv[1])] cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:8];
  NSURLSession *session = [NSURLSession sessionWithConfiguration:NSURLSessionConfiguration.ephemeralSessionConfiguration];
  [[session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
    answered = response != nil;
    if (error) fprintf(stderr, "%s %ld\n", error.domain.UTF8String, (long)error.code);
    dispatch_semaphore_signal(done);
  }] resume];
  dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 12 * NSEC_PER_SEC));
  return answered ? 0 : 1;
}
EOF
xcrun -sdk iphonesimulator clang -target arm64-apple-ios17.0-simulator -fobjc-arc -framework Foundation "$BIN.m" -o "$BIN" ||
  { echo "simulator network: probe not built"; exit 0; }
answers() { # $1 = tries
  local i
  for i in $(seq 1 "$1"); do
    xcrun simctl spawn "$UDID" "$BIN" https://www.apple.com && { echo "simulator network: ok (try $i)"; return 0; }
    xcrun simctl spawn "$UDID" launchctl stop com.apple.trustd
    sleep 3
  done
  return 1
}
answers 4 && exit 0
echo "simulator network: no answer, simulator restarted"
xcrun simctl shutdown "$UDID"; xcrun simctl boot "$UDID"; xcrun simctl bootstatus "$UDID" -b > /dev/null
answers 6 && exit 0
echo "simulator network: no answer after a restart"; exit 1
