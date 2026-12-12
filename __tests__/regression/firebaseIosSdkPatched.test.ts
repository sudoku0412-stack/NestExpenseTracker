import * as fs from 'fs';
import * as path from 'path';

/**
 * Firebase's Nov 3 2026 notice (eMudhra intermediate-CA compromise):
 * FirebaseFirestore on Apple platforms, up to and including 13.1.0, compiles
 * a TLS root bundle into the app that still trusts the revoked CAs, so an
 * installed build can be man-in-the-middled. Patched releases are 12.19.3
 * (the last CocoaPods line) and 13.1.1+. Android's Firestore SDK is not
 * affected. These checks stop a dependency bump or a stale Podfile.lock from
 * quietly putting an affected SDK back into the iOS build.
 */

const root = path.join(__dirname, '..', '..');

function parse(version: string): number[] {
  return version.split('.').map((n) => parseInt(n, 10));
}

function atLeast(version: string, min: string): boolean {
  const a = parse(version);
  const b = parse(min);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

function isPatchedFirestoreIos(version: string): boolean {
  if (version === '12.19.3') return true;
  return atLeast(version, '13.1.1');
}

describe('Firebase Apple SDK carries the eMudhra TLS patch', () => {
  it('knows which versions are patched', () => {
    expect(isPatchedFirestoreIos('11.11.0')).toBe(false);
    expect(isPatchedFirestoreIos('12.10.0')).toBe(false);
    expect(isPatchedFirestoreIos('12.19.2')).toBe(false);
    expect(isPatchedFirestoreIos('12.19.3')).toBe(true);
    expect(isPatchedFirestoreIos('13.1.0')).toBe(false);
    expect(isPatchedFirestoreIos('13.1.1')).toBe(true);
    expect(isPatchedFirestoreIos('13.2.0')).toBe(true);
  });

  it('pins a patched SDK in ios/Podfile unless RNFB already defaults to one', () => {
    const podfile = fs.readFileSync(path.join(root, 'ios', 'Podfile'), 'utf8');
    const pin = podfile.match(/^\$FirebaseSDKVersion\s*=\s*'([\d.]+)'/m);
    const rnfbApp = JSON.parse(
      fs.readFileSync(
        path.join(root, 'node_modules', '@react-native-firebase', 'app', 'package.json'),
        'utf8',
      ),
    );
    const effective = pin ? pin[1] : rnfbApp.sdkVersions.ios.firebase;
    expect(isPatchedFirestoreIos(effective)).toBe(true);
  });

  it('locks a patched FirebaseFirestore in ios/Podfile.lock', () => {
    const lock = fs.readFileSync(path.join(root, 'ios', 'Podfile.lock'), 'utf8');
    const locked = lock.match(/^ {2}- FirebaseFirestore \(([\d.]+)\):?$/m);
    expect(locked).not.toBeNull();
    expect(isPatchedFirestoreIos(locked![1])).toBe(true);
  });
});
