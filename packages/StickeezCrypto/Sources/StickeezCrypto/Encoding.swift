import Foundation

public enum EncodingError: Error, Equatable {
    case invalid(String)
}

/// Concatenates byte strings (explicit, so the type checker doesn't have to solve long `+` chains).
func concat(_ parts: Data...) -> Data {
    var out = Data(capacity: parts.reduce(0) { $0 + $1.count })
    for p in parts { out.append(p) }
    return out
}

extension Data {
    /// 4-byte big-endian unsigned integer.
    static func u32(_ n: UInt32) -> Data {
        Swift.withUnsafeBytes(of: n.bigEndian) { Data($0) }
    }

    /// Length-prefixed bytes: u32(len) ‖ bytes.
    static func lp(_ bytes: Data) -> Data {
        concat(u32(UInt32(bytes.count)), bytes)
    }

    static func lp(_ string: String) -> Data {
        lp(Data(string.utf8))
    }

    func readU32(at offset: Int) -> UInt32 {
        let i = startIndex + offset
        return self[i..<i + 4].reduce(0) { $0 << 8 | UInt32($1) }
    }

    /// A copy with indices starting at 0 (slices keep their parent's indices).
    var rebased: Data { Data(self) }

    public init(hex: String) throws {
        guard hex.count % 2 == 0 else { throw EncodingError.invalid("odd hex length") }
        var bytes = [UInt8]()
        bytes.reserveCapacity(hex.count / 2)
        var i = hex.startIndex
        while i < hex.endIndex {
            let j = hex.index(i, offsetBy: 2)
            guard let b = UInt8(hex[i..<j], radix: 16) else { throw EncodingError.invalid("bad hex") }
            bytes.append(b)
            i = j
        }
        self.init(bytes)
    }

    public var hex: String { map { String(format: "%02x", $0) }.joined() }
}

public enum Base64URL {
    /// Canonical unpadded base64url.
    public static func encode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// Decodes canonical unpadded base64url; rejects padding, other alphabets and stray bits.
    public static func decode(_ string: String) throws -> Data {
        guard string.range(of: "^[A-Za-z0-9_-]*$", options: .regularExpression) != nil, string.count % 4 != 1 else {
            throw EncodingError.invalid("not base64url")
        }
        var s = string.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        s += String(repeating: "=", count: (4 - s.count % 4) % 4)
        guard let data = Data(base64Encoded: s), encode(data) == string else {
            throw EncodingError.invalid("non-canonical base64url")
        }
        return data
    }
}

/// Crockford base32 (recovery keys and pairing codes, crypto.md §2.4).
public enum Base32 {
    static let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    public static func encode(_ data: Data) -> String {
        var out = ""
        var acc = 0, bits = 0
        for b in data {
            acc = (acc << 8) | Int(b)
            bits += 8
            while bits >= 5 {
                bits -= 5
                out.append(alphabet[(acc >> bits) & 31])
            }
            acc &= (1 << bits) - 1
        }
        if bits > 0 { out.append(alphabet[(acc << (5 - bits)) & 31]) }
        return out
    }

    /// Reads what a person typed: case-insensitive, ignores `-` and spaces, O→0, I/L→1.
    public static func decode(_ input: String, byteCount: Int) throws -> Data {
        let s = input.uppercased().filter { $0 != "-" && !$0.isWhitespace }
            .replacingOccurrences(of: "O", with: "0")
            .replacingOccurrences(of: "I", with: "1")
            .replacingOccurrences(of: "L", with: "1")
        guard s.count == (byteCount * 8 + 4) / 5 else { throw EncodingError.invalid("wrong length") }
        var out = Data(capacity: byteCount)
        var acc = 0, bits = 0
        for c in s {
            guard let v = alphabet.firstIndex(of: c) else { throw EncodingError.invalid("invalid character \(c)") }
            acc = (acc << 5) | v
            bits += 5
            if bits >= 8 && out.count < byteCount {
                bits -= 8
                out.append(UInt8((acc >> bits) & 0xff))
                acc &= (1 << bits) - 1
            }
        }
        guard acc == 0 else { throw EncodingError.invalid("non-zero padding bits") }
        return out
    }
}
