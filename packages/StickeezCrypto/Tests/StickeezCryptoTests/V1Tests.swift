import CryptoKit
import Foundation
import Testing
@testable import StickeezCrypto

/// fixtures/crypto/v1.json, written by packages/crypto (WebCrypto). CryptoKit must match it byte for byte.
struct Vectors {
    let json: [String: Any]
    init() throws {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("../../fixtures/crypto/v1.json").standardizedFileURL
        json = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    }
    var inputs: [String: Any] { json["inputs"] as! [String: Any] }
    func hex(_ path: String...) throws -> Data {
        var node: Any = json
        for key in path { node = (node as! [String: Any])[key]! }
        return try Data(hex: node as! String)
    }
    var ak: Data { try! Data(hex: inputs["ak"] as! String) }
    var rk: Data { try! Data(hex: inputs["rk"] as! String) }
    var userId: String { inputs["userId"] as! String }
    var docId: String { inputs["docId"] as! String }
    var deviceId: String { inputs["deviceId"] as! String }
    var credentialId: String { inputs["credentialId"] as! String }
    var epoch: UInt32 { UInt32(inputs["epoch"] as! Int) }
}

@Suite struct SharedVectors {
    let v: Vectors
    init() throws { v = try Vectors() }

    @Test func keysAndIndexId() throws {
        #expect(V1.docKey(ak: v.ak, userId: v.userId, docId: v.docId).hex == v.json["docKey"] as! String)
        #expect(V1.indexDocId(ak: v.ak, userId: v.userId) == v.json["indexDocId"] as! String)
    }

    @Test func blobs() throws {
        for b in v.json["blobs"] as! [[String: Any]] {
            let ctx = V1.BlobContext(ak: v.ak, userId: v.userId, docId: v.docId, epoch: v.epoch, kind: BlobKind(rawValue: b["kind"] as! String)!)
            let plaintext = try Data(hex: b["plaintext"] as! String)
            let expected = b["blob"] as! String
            #expect(try V1.encryptBlob(ctx, plaintext, nonce: Data(hex: b["nonce"] as! String)).hex == expected)
            #expect(try V1.decryptBlob(ctx, Data(hex: expected)) == plaintext)
            #expect(V1.paddedSize(plaintext.count) == b["paddedLength"] as! Int)
        }
    }

    @Test func recovery() throws {
        let env = try v.hex("recovery", "envelope")
        #expect(try V1.wrapRecovery(userId: v.userId, epoch: v.epoch, rk: v.rk, ak: v.ak, nonce: v.hex("recovery", "nonce")) == env)
        #expect(try V1.unwrapRecovery(userId: v.userId, epoch: v.epoch, rk: v.rk, envelope: env) == v.ak)
        #expect(V1.formatRecoveryKey(v.rk) == v.json["recoveryKeyText"] as! String)
        #expect(try V1.parseRecoveryKey(v.json["recoveryKeyText"] as! String) == v.rk)
    }

    @Test func deviceEnvelope() throws {
        let device = try P256.KeyAgreement.PrivateKey(rawRepresentation: v.hex("device", "device", "d"))
        let eph = try P256.KeyAgreement.PrivateKey(rawRepresentation: v.hex("device", "ephemeral", "d"))
        #expect(device.publicKeyX963 == (try v.hex("device", "device", "publicKey")))
        let env = try v.hex("device", "envelope")
        let made = try V1.wrapForDevice(
            userId: v.userId, epoch: v.epoch, deviceId: v.deviceId, devicePublicKey: device.publicKeyX963, ak: v.ak,
            ephemeral: eph, nonce: v.hex("device", "nonce"))
        #expect(made == env)
        #expect(try V1.unwrapForDevice(userId: v.userId, epoch: v.epoch, deviceId: v.deviceId, device: device, envelope: env) == v.ak)
    }

    @Test func passkeyEnvelope() throws {
        #expect(V1.prfSalt == (try v.hex("passkeyPrf", "prfSalt")))
        let prf = try v.hex("passkeyPrf", "prfOutput")
        let env = try v.hex("passkeyPrf", "envelope")
        let made = try V1.wrapForPasskey(userId: v.userId, epoch: v.epoch, credentialId: v.credentialId, prfOutput: prf, ak: v.ak, nonce: v.hex("passkeyPrf", "nonce"))
        #expect(made == env)
        #expect(try V1.unwrapForPasskey(userId: v.userId, epoch: v.epoch, credentialId: v.credentialId, prfOutput: prf, envelope: env) == v.ak)
    }
}

@Suite struct Behavior {
    let ctx = V1.BlobContext(ak: V1.randomBytes(32), userId: String(repeating: "u", count: 22), docId: String(repeating: "d", count: 22), epoch: 1, kind: .changes)

    @Test func blobsRefuseOtherContexts() throws {
        let blob = try V1.encryptBlob(ctx, Data("note text".utf8))
        var wrong = [ctx, ctx, ctx, ctx, ctx]
        wrong[0].docId = String(repeating: "e", count: 22)
        wrong[1].userId = String(repeating: "v", count: 22)
        wrong[2].kind = .snapshot
        wrong[3].epoch = 2
        wrong[4].ak = V1.randomBytes(32)
        for w in wrong { #expect(throws: CryptoError.self) { try V1.decryptBlob(w, blob) } }
        var flipped = blob
        flipped[30] ^= 1
        #expect(throws: CryptoError.self) { try V1.decryptBlob(ctx, flipped) }
        #expect(try V1.decryptBlob(ctx, blob) == Data("note text".utf8))
    }

    @Test func decryptsSlicesWithNonZeroStartIndex() throws {
        let blob = try V1.encryptBlob(ctx, Data("x".utf8))
        let padded = Data([9, 9, 9]) + blob
        #expect(try V1.decryptBlob(ctx, padded.dropFirst(3)) == Data("x".utf8))
    }

    @Test func secureEnclaveKeyOpensDeviceEnvelopes() throws {
        guard SecureEnclave.isAvailable else { return }
        let se = try SecureEnclave.P256.KeyAgreement.PrivateKey()
        let ak = V1.randomBytes(32)
        let env = try V1.wrapForDevice(userId: "u", epoch: 1, deviceId: "mac", devicePublicKey: se.publicKeyX963, ak: ak)
        #expect(try V1.unwrapForDevice(userId: "u", epoch: 1, deviceId: "mac", device: se, envelope: env) == ak)
    }

    @Test func encodings() throws {
        for n in 0..<40 {
            let d = V1.randomBytes(n)
            #expect(try Base64URL.decode(Base64URL.encode(d)) == d)
            #expect(try Base32.decode(Base32.encode(d), byteCount: n) == d)
        }
        #expect(throws: EncodingError.self) { try Base64URL.decode("QR") }
        #expect(throws: EncodingError.self) { try Base64URL.decode("a") }
        #expect(throws: EncodingError.self) { try Base64URL.decode("ab+/") }
    }
}
