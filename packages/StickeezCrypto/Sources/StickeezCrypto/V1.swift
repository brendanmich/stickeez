// docs/security/crypto.md, v1, on CryptoKit. Section numbers refer to that spec.
// Optional `nonce` / `ephemeral` parameters exist only so test vectors can be reproduced.
import CryptoKit
import Foundation

public enum CryptoError: Error, Equatable {
    case decryptFailed(String)
    case badInput(String)
}

/// Something that can do P-256 key agreement: a software key or a Secure Enclave key (ADR 0004).
public protocol KeyAgreementKey: Sendable {
    var publicKeyX963: Data { get }
    func sharedSecret(with peer: P256.KeyAgreement.PublicKey) throws -> Data
}

extension P256.KeyAgreement.PrivateKey: KeyAgreementKey {
    public var publicKeyX963: Data { publicKey.x963Representation }
    public func sharedSecret(with peer: P256.KeyAgreement.PublicKey) throws -> Data {
        try sharedSecretFromKeyAgreement(with: peer).withUnsafeBytes { Data($0) }
    }
}

extension SecureEnclave.P256.KeyAgreement.PrivateKey: KeyAgreementKey {
    public var publicKeyX963: Data { publicKey.x963Representation }
    public func sharedSecret(with peer: P256.KeyAgreement.PublicKey) throws -> Data {
        try sharedSecretFromKeyAgreement(with: peer).withUnsafeBytes { Data($0) }
    }
}

public enum BlobKind: String, Sendable, Codable {
    case changes, snapshot
}

public enum V1 {
    static let version: UInt8 = 0x01

    // MARK: Primitives

    static func hkdf(_ ikm: Data, salt: Data, info: Data, count: Int) -> Data {
        HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: ikm), salt: salt, info: info, outputByteCount: count)
            .withUnsafeBytes { Data($0) }
    }

    /// AES-256-GCM; returns ciphertext ‖ tag (WebCrypto's layout).
    static func seal(_ key: Data, nonce: Data, aad: Data, _ plaintext: Data) throws -> Data {
        let box = try AES.GCM.seal(plaintext, using: SymmetricKey(data: key), nonce: AES.GCM.Nonce(data: nonce), authenticating: aad)
        return box.ciphertext + box.tag
    }

    static func open(_ key: Data, nonce: Data, aad: Data, _ sealed: Data) throws -> Data {
        guard sealed.count >= 16 else { throw CryptoError.decryptFailed("too short") }
        do {
            let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: nonce), ciphertext: sealed.dropLast(16), tag: sealed.suffix(16))
            return try AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: aad)
        } catch {
            throw CryptoError.decryptFailed("authentication failed")
        }
    }

    public static func randomBytes(_ n: Int) -> Data {
        var g = SystemRandomNumberGenerator()
        return Data((0..<n).map { _ in UInt8.random(in: .min ... .max, using: &g) })
    }

    // MARK: §2 keys

    public static func docKey(ak: Data, userId: String, docId: String) -> Data {
        hkdf(ak, salt: Data(userId.utf8), info: Data("stickeez/v1/doc-key/\(docId)".utf8), count: 32)
    }

    public static func indexDocId(ak: Data, userId: String) -> String {
        Base64URL.encode(hkdf(ak, salt: Data(userId.utf8), info: Data("stickeez/v1/index-id".utf8), count: 16))
    }

    public static func formatRecoveryKey(_ rk: Data) -> String {
        precondition(rk.count == 32)
        let s = Array(Base32.encode(rk))
        return stride(from: 0, to: s.count, by: 4).map { String(s[$0..<min($0 + 4, s.count)]) }.joined(separator: "-")
    }

    public static func parseRecoveryKey(_ text: String) throws -> Data {
        try Base32.decode(text, byteCount: 32)
    }

    // MARK: §3 blobs

    public static func paddedSize(_ length: Int) -> Int {
        let size = length + 4
        if size > 65536 { return (size + 65535) / 65536 * 65536 }
        var p = 256
        while p < size { p *= 2 }
        return p
    }

    static func pad(_ p: Data) -> Data {
        var out = concat(.u32(UInt32(p.count)), p)
        out.append(Data(count: paddedSize(p.count) - out.count))
        return out
    }

    static func unpad(_ pp: Data) throws -> Data {
        guard pp.count >= 4 else { throw CryptoError.decryptFailed("padded plaintext too short") }
        let len = Int(pp.readU32(at: 0))
        guard len <= pp.count - 4 else { throw CryptoError.decryptFailed("bad padding length") }
        let start = pp.startIndex
        guard pp[(start + 4 + len)...].allSatisfy({ $0 == 0 }) else { throw CryptoError.decryptFailed("non-zero padding") }
        return Data(pp[(start + 4)..<(start + 4 + len)])
    }

    public static func blobAad(userId: String, docId: String, epoch: UInt32, kind: BlobKind) -> Data {
        concat(Data("stickeez/v1/blob".utf8), .lp(userId), .lp(docId), .u32(epoch), .lp(kind.rawValue))
    }

    public struct BlobContext: Sendable {
        public var ak: Data, userId: String, docId: String, epoch: UInt32, kind: BlobKind
        public init(ak: Data, userId: String, docId: String, epoch: UInt32, kind: BlobKind) {
            self.ak = ak; self.userId = userId; self.docId = docId; self.epoch = epoch; self.kind = kind
        }
    }

    public static func encryptBlob(_ ctx: BlobContext, _ plaintext: Data, nonce: Data? = nil) throws -> Data {
        let n = nonce ?? randomBytes(12)
        let key = docKey(ak: ctx.ak, userId: ctx.userId, docId: ctx.docId)
        let ct = try seal(key, nonce: n, aad: blobAad(userId: ctx.userId, docId: ctx.docId, epoch: ctx.epoch, kind: ctx.kind), pad(plaintext))
        return concat(Data([version]), .u32(ctx.epoch), n, ct)
    }

    public static func decryptBlob(_ ctx: BlobContext, _ blob: Data) throws -> Data {
        let b = blob.rebased
        guard b.count >= 1 + 4 + 12 + 16, b[0] == version else { throw CryptoError.decryptFailed("unknown blob version") }
        guard b.readU32(at: 1) == ctx.epoch else { throw CryptoError.decryptFailed("epoch mismatch") }
        let key = docKey(ak: ctx.ak, userId: ctx.userId, docId: ctx.docId)
        let aad = blobAad(userId: ctx.userId, docId: ctx.docId, epoch: ctx.epoch, kind: ctx.kind)
        return try unpad(open(key, nonce: b[5..<17], aad: aad, b[17...]))
    }

    // MARK: §4 key envelopes

    public enum EnvelopeKind: String, Sendable { case recovery, device, passkeyPrf = "passkey_prf" }

    public static func envelopeAad(userId: String, kind: EnvelopeKind, owner: String, epoch: UInt32) -> Data {
        concat(Data("stickeez/v1/envelope".utf8), .lp(userId), .lp(kind.rawValue), .lp(owner), .u32(epoch))
    }

    static func recoveryKek(_ rk: Data, userId: String) -> Data {
        hkdf(rk, salt: Data(userId.utf8), info: Data("stickeez/v1/recovery-kek".utf8), count: 32)
    }

    public static func wrapRecovery(userId: String, epoch: UInt32, rk: Data, ak: Data, nonce: Data? = nil) throws -> Data {
        let n = nonce ?? randomBytes(12)
        let ct = try seal(recoveryKek(rk, userId: userId), nonce: n, aad: envelopeAad(userId: userId, kind: .recovery, owner: "", epoch: epoch), ak)
        return concat(Data([version]), n, ct)
    }

    public static func unwrapRecovery(userId: String, epoch: UInt32, rk: Data, envelope: Data) throws -> Data {
        let e = envelope.rebased
        guard e.count == 1 + 12 + 32 + 16, e[0] == version else { throw CryptoError.decryptFailed("bad recovery envelope") }
        return try open(recoveryKek(rk, userId: userId), nonce: e[1..<13], aad: envelopeAad(userId: userId, kind: .recovery, owner: "", epoch: epoch), e[13...])
    }

    static func deviceKek(_ z: Data, userId: String, eph: Data, device: Data) -> Data {
        hkdf(z, salt: Data(userId.utf8), info: concat(Data("stickeez/v1/device-kek".utf8), eph, device), count: 32)
    }

    public static func wrapForDevice(
        userId: String, epoch: UInt32, deviceId: String, devicePublicKey: Data, ak: Data,
        ephemeral: P256.KeyAgreement.PrivateKey? = nil, nonce: Data? = nil
    ) throws -> Data {
        let eph = ephemeral ?? P256.KeyAgreement.PrivateKey()
        let peer = try P256.KeyAgreement.PublicKey(x963Representation: devicePublicKey)
        let kek = deviceKek(try eph.sharedSecret(with: peer), userId: userId, eph: eph.publicKeyX963, device: devicePublicKey)
        let n = nonce ?? randomBytes(12)
        let ct = try seal(kek, nonce: n, aad: envelopeAad(userId: userId, kind: .device, owner: deviceId, epoch: epoch), ak)
        return concat(Data([version]), eph.publicKeyX963, n, ct)
    }

    public static func unwrapForDevice(userId: String, epoch: UInt32, deviceId: String, device: KeyAgreementKey, envelope: Data) throws -> Data {
        let e = envelope.rebased
        guard e.count == 1 + 65 + 12 + 32 + 16, e[0] == version else { throw CryptoError.decryptFailed("bad device envelope") }
        let eph = Data(e[1..<66])
        let z = try device.sharedSecret(with: P256.KeyAgreement.PublicKey(x963Representation: eph))
        let kek = deviceKek(z, userId: userId, eph: eph, device: device.publicKeyX963)
        return try open(kek, nonce: e[66..<78], aad: envelopeAad(userId: userId, kind: .device, owner: deviceId, epoch: epoch), e[78...])
    }

    /// The WebAuthn `prf.eval.first` input.
    public static var prfSalt: Data { Data(SHA256.hash(data: Data("stickeez/v1/prf-salt".utf8))) }

    static func prfKek(_ prf: Data, userId: String) -> Data {
        hkdf(prf, salt: Data(userId.utf8), info: Data("stickeez/v1/prf-kek".utf8), count: 32)
    }

    public static func wrapForPasskey(userId: String, epoch: UInt32, credentialId: String, prfOutput: Data, ak: Data, nonce: Data? = nil) throws -> Data {
        let n = nonce ?? randomBytes(12)
        let aad = envelopeAad(userId: userId, kind: .passkeyPrf, owner: credentialId, epoch: epoch)
        return concat(Data([version]), n, try seal(prfKek(prfOutput, userId: userId), nonce: n, aad: aad, ak))
    }

    public static func unwrapForPasskey(userId: String, epoch: UInt32, credentialId: String, prfOutput: Data, envelope: Data) throws -> Data {
        let e = envelope.rebased
        guard e.count == 1 + 12 + 32 + 16, e[0] == version else { throw CryptoError.decryptFailed("bad passkey envelope") }
        let aad = envelopeAad(userId: userId, kind: .passkeyPrf, owner: credentialId, epoch: epoch)
        return try open(prfKek(prfOutput, userId: userId), nonce: e[1..<13], aad: aad, e[13...])
    }

    // MARK: §5 pairing (the Mac's side)

    public static let pairingQrPrefix = "stickeez-pair:1:"

    public static func formatPairingQr(pairingId: String, secret: Data) -> String {
        precondition(secret.count == 32)
        return pairingQrPrefix + pairingId + ":" + Base64URL.encode(secret)
    }

    /// A fresh pairing secret: 32 bytes for the QR code, 60 bits (8 bytes, top 4 bits zero) for the typed code.
    public static func randomPairingSecret(qr: Bool) -> Data {
        var s = randomBytes(qr ? 32 : 8)
        if !qr { s[s.startIndex] &= 0x0f }
        return s
    }

    /// 16 Crockford base32 characters in groups of 4: the 20-bit lookup ID, then the 60-bit secret.
    public static func formatPairingCode(lookup: UInt32, secret: Data) -> String {
        precondition(lookup < 1 << 20 && secret.count == 8 && secret[secret.startIndex] >> 4 == 0)
        let s = secret.reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
        // 80 bits: lookup (20) ‖ secret (60), as 10 bytes.
        let high = UInt64(lookup) << 44 | s >> 16   // top 64 bits
        let low = UInt16(s & 0xffff)                 // last 16 bits
        var bytes = Data()
        for i in (0..<8).reversed() { bytes.append(UInt8((high >> (UInt64(i) * 8)) & 0xff)) }
        bytes.append(UInt8(low >> 8)); bytes.append(UInt8(low & 0xff))
        let chars = Array(Base32.encode(bytes))
        return stride(from: 0, to: 16, by: 4).map { String(chars[$0..<$0 + 4]) }.joined(separator: "-")
    }

    static func pairingMacKey(_ secret: Data) -> SymmetricKey {
        SymmetricKey(data: hkdf(secret, salt: Data(), info: Data("stickeez/v1/pairing-mac".utf8), count: 32))
    }

    public static func pairingJoinTag(secret: Data, pairingId: String, phonePub: Data) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: concat(Data("stickeez/v1/pairing-join".utf8), .lp(pairingId), phonePub), using: pairingMacKey(secret)))
    }

    /// Constant-time check that the phone that joined knows the secret.
    public static func verifyPairingJoin(secret: Data, pairingId: String, phonePub: Data, tag: Data) -> Bool {
        HMAC<SHA256>.isValidAuthenticationCode(tag, authenticating: concat(Data("stickeez/v1/pairing-join".utf8), .lp(pairingId), phonePub), using: pairingMacKey(secret))
    }

    public struct PairingApproval: Sendable, Equatable {
        public let ephPub: Data
        public let envelope: Data
        public let tag: Data
    }

    /// Wraps the account key for the phone whose join tag was verified.
    public static func approvePairing(
        secret: Data, pairingId: String, phonePub: Data, userId: String, epoch: UInt32, ak: Data,
        ephemeral: P256.KeyAgreement.PrivateKey? = nil, nonce: Data? = nil
    ) throws -> PairingApproval {
        let eph = ephemeral ?? P256.KeyAgreement.PrivateKey()
        let z = try eph.sharedSecret(with: P256.KeyAgreement.PublicKey(x963Representation: phonePub))
        let kek = hkdf(z, salt: secret, info: concat(Data("stickeez/v1/pairing-kek".utf8), eph.publicKeyX963, phonePub), count: 32)
        let n = nonce ?? randomBytes(12)
        let payload = concat(.u32(epoch), .lp(userId), ak)
        let envelope = concat(Data([version]), n, try seal(kek, nonce: n, aad: concat(Data("stickeez/v1/pairing".utf8), .lp(pairingId)), payload))
        let tag = Data(HMAC<SHA256>.authenticationCode(
            for: concat(Data("stickeez/v1/pairing-approve".utf8), .lp(pairingId), eph.publicKeyX963, envelope), using: pairingMacKey(secret)))
        return PairingApproval(ephPub: eph.publicKeyX963, envelope: envelope, tag: tag)
    }
}
