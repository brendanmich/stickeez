// Phase 0, spike 4: reproduce WebCrypto's vectors with CryptoKit, then write CryptoKit's own
// vectors for WebCrypto to check. Also: does a Secure Enclave P-256 key-agreement key work here?
// Usage: CryptoProbe --verify <webcrypto.json> --out <cryptokit.json>
import CryptoKit
import Foundation

var failures = 0
func check(_ name: String, _ ok: Bool) {
    if !ok { failures += 1 }
    print("\(ok ? "ok  " : "FAIL") [cryptokit ← webcrypto] \(name)")
}

extension Data {
    init(hex: String) {
        var bytes = [UInt8]()
        var i = hex.startIndex
        while i < hex.endIndex {
            let j = hex.index(i, offsetBy: 2)
            bytes.append(UInt8(hex[i..<j], radix: 16)!)
            i = j
        }
        self = Data(bytes)
    }
    var hex: String { map { String(format: "%02x", $0) }.joined() }
}

func hkdf(_ ikm: Data, salt: Data, info: Data, length: Int) -> Data {
    HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: ikm), salt: salt, info: info, outputByteCount: length)
        .withUnsafeBytes { Data($0) }
}
func seal(_ key: Data, nonce: Data, aad: Data, _ pt: Data) throws -> Data {
    let box = try AES.GCM.seal(pt, using: SymmetricKey(data: key), nonce: try AES.GCM.Nonce(data: nonce), authenticating: aad)
    return box.ciphertext + box.tag   // WebCrypto's layout: ciphertext ‖ 16-byte tag
}
func open(_ key: Data, nonce: Data, aad: Data, _ sealed: Data) throws -> Data {
    let box = try AES.GCM.SealedBox(nonce: try AES.GCM.Nonce(data: nonce), ciphertext: sealed.dropLast(16), tag: sealed.suffix(16))
    return try AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: aad)
}
func shared(_ secret: SharedSecret) -> Data { secret.withUnsafeBytes { Data($0) } }

let args = CommandLine.arguments
func arg(_ name: String) -> String? { args.firstIndex(of: name).flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } }

// 1. Reproduce WebCrypto's vectors.
if let path = arg("--verify") {
    let v = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as! [String: Any]
    for (i, t) in (v["hkdf"] as! [[String: Any]]).enumerated() {
        let okm = hkdf(Data(hex: t["ikm"] as! String), salt: Data(hex: t["salt"] as! String), info: Data(hex: t["info"] as! String), length: t["length"] as! Int)
        check("hkdf \(i)", okm.hex == t["okm"] as! String)
    }
    for (i, t) in (v["gcm"] as! [[String: Any]]).enumerated() {
        let key = Data(hex: t["key"] as! String), nonce = Data(hex: t["nonce"] as! String), aad = Data(hex: t["aad"] as! String)
        let sealed = Data(hex: t["sealed"] as! String)
        check("gcm seal \(i)", (try? seal(key, nonce: nonce, aad: aad, Data(hex: t["plaintext"] as! String)).hex) == t["sealed"] as? String)
        check("gcm open \(i)", (try? open(key, nonce: nonce, aad: aad, sealed).hex) == t["plaintext"] as? String)
        check("gcm rejects other AAD \(i)", (try? open(key, nonce: nonce, aad: aad + Data([0]), sealed)) == nil)
        var flipped = sealed
        flipped[0] ^= 1
        check("gcm rejects a flipped bit \(i)", (try? open(key, nonce: nonce, aad: aad, flipped)) == nil)
    }
    for (i, t) in (v["hmac"] as! [[String: Any]]).enumerated() {
        let mac = HMAC<SHA256>.authenticationCode(for: Data(hex: t["data"] as! String), using: SymmetricKey(data: Data(hex: t["key"] as! String)))
        check("hmac \(i)", Data(mac).hex == t["mac"] as! String)
    }
    for (i, t) in (v["ecdh"] as! [[String: Any]]).enumerated() {
        let peer = try P256.KeyAgreement.PublicKey(x963Representation: Data(hex: t["peerPublicRaw"] as! String))
        let fromRaw = try P256.KeyAgreement.PrivateKey(rawRepresentation: Data(hex: t["privateD"] as! String))
        let fromDer = try P256.KeyAgreement.PrivateKey(derRepresentation: Data(hex: t["privatePkcs8"] as! String))
        check("ecdh \(i) (raw private key)", shared(try fromRaw.sharedSecretFromKeyAgreement(with: peer)).hex == t["shared"] as! String)
        check("ecdh \(i) (PKCS#8 private key)", shared(try fromDer.sharedSecretFromKeyAgreement(with: peer)).hex == t["shared"] as! String)
    }
}

// 2. Write CryptoKit's own vectors (fresh random inputs) for WebCrypto to verify.
if let out = arg("--out") {
    func rand(_ n: Int) -> Data { Data((0..<n).map { _ in UInt8.random(in: 0...255) }) }
    var v: [String: Any] = ["source": "cryptokit"]
    v["hkdf"] = (0..<3).map { i -> [String: Any] in
        let ikm = rand(32), salt = rand(i * 8), info = Data("stickeez/v1/test/\(i)".utf8)
        return ["ikm": ikm.hex, "salt": salt.hex, "info": info.hex, "length": 32, "okm": hkdf(ikm, salt: salt, info: info, length: 32).hex]
    }
    v["gcm"] = try (0..<3).map { i -> [String: Any] in
        let key = rand(32), nonce = rand(12), aad = rand(i * 20), pt = rand(i * 333)
        return ["key": key.hex, "nonce": nonce.hex, "aad": aad.hex, "plaintext": pt.hex, "sealed": try seal(key, nonce: nonce, aad: aad, pt).hex]
    }
    let hk = rand(32), hd = Data("approve".utf8)
    v["hmac"] = [["key": hk.hex, "data": hd.hex, "mac": Data(HMAC<SHA256>.authenticationCode(for: hd, using: SymmetricKey(data: hk))).hex]]
    v["ecdh"] = try (0..<2).map { _ -> [String: Any] in
        let a = P256.KeyAgreement.PrivateKey(), b = P256.KeyAgreement.PrivateKey()
        return [
            "privateD": a.rawRepresentation.hex,
            "privatePkcs8": a.derRepresentation.hex,
            "peerPublicRaw": b.publicKey.x963Representation.hex,
            "shared": shared(try a.sharedSecretFromKeyAgreement(with: b.publicKey)).hex,
        ]
    }
    try JSONSerialization.data(withJSONObject: v, options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: out))
    print("wrote \(out)")
}

// 3. Secure Enclave: can this (unsigned / self-signed) process create an SE key-agreement key,
// agree with a software key, and restore the key from its opaque dataRepresentation?
if args.contains("--secure-enclave") {
    print("SecureEnclave.isAvailable = \(SecureEnclave.isAvailable)")
    do {
        let se = try SecureEnclave.P256.KeyAgreement.PrivateKey()
        let peer = P256.KeyAgreement.PrivateKey()
        let s1 = shared(try se.sharedSecretFromKeyAgreement(with: peer.publicKey))
        let s2 = shared(try peer.sharedSecretFromKeyAgreement(with: se.publicKey))
        let restored = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: se.dataRepresentation)
        let s3 = shared(try restored.sharedSecretFromKeyAgreement(with: peer.publicKey))
        print("\(s1 == s2 && s1 == s3 ? "ok  " : "FAIL") secure enclave key agreement + restore (blob \(se.dataRepresentation.count) bytes)")
        if !(s1 == s2 && s1 == s3) { failures += 1 }
    } catch {
        print("info secure enclave unavailable to this process: \(error)")
    }
}

print(failures == 0 ? "all checks passed" : "\(failures) check(s) failed")
exit(failures == 0 ? 0 : 1)
