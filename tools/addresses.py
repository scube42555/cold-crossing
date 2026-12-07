#!/usr/bin/env python3
"""Addresses for the optical goals and the address book (OPTICAL-DESIGN.md, G5). Python stdlib only, so it runs on Tails.

classify(text) -> Address(chain, network, kind, text), or raises AddressError. It checks the checksum and the prefix:
  Midnight (Bech32m):  mn_addr[_<net>]1...  unshielded    mn_shield-addr[_<net>]1...  shielded    mn_dust[_<net>]1...  dust
                       (no network segment means mainnet)
  Cardano (Bech32):    addr_test1... / addr1...  a payment address; the header byte says test or main, and only the
                       person can say which test network (preprod or preview)
Any other mn_ type (a shielded secret key is mn_shield-esk...) is refused without being shown back. The cold scripts and
cold-address-book decode Midnight addresses again with the SDK; this is the first gate, and what tells the kinds apart.
"""
import re

CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
BECH32, BECH32M = 1, 0x2BC830A3
NETWORKS = ("preview", "preprod", "mainnet", "undeployed")
MIDNIGHT_KINDS = {"addr": "unshielded", "shield-addr": "shielded", "dust": "dust"}
KIND_PREFIX = {v: k for k, v in MIDNIGHT_KINDS.items()}
NAME = re.compile(r"^[a-z0-9][a-z0-9._-]{0,31}$")  # an address book name: never long enough to be an address
MAX_ADDRESS = 300


class AddressError(Exception):
    pass


class Address:
    def __init__(self, chain, network, kind, text):
        self.chain, self.network, self.kind, self.text = chain, network, kind, text

    @property
    def place(self):
        """The book's key for it: chain and network, e.g. midnight-preprod."""
        return "%s-%s" % (self.chain, self.network)

    def __repr__(self):
        return "Address(%s %s %s)" % (self.chain, self.network, self.kind)


def _polymod(values):
    gen = (0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3)
    chk = 1
    for v in values:
        top = chk >> 25
        chk = (chk & 0x1FFFFFF) << 5 ^ v
        for i in range(5):
            chk ^= gen[i] if (top >> i) & 1 else 0
    return chk


def _expand(hrp):
    return [ord(c) >> 5 for c in hrp] + [0] + [ord(c) & 31 for c in hrp]


def decode(text):
    """(hrp, 5-bit words, constant) of a Bech32 or Bech32m string of any length, or AddressError."""
    if not 8 <= len(text) <= MAX_ADDRESS or any(ord(c) < 33 or ord(c) > 126 for c in text):
        raise AddressError("not an address (length or characters)")
    if text.lower() != text and text.upper() != text:
        raise AddressError("not an address (mixed case)")
    text = text.lower()
    pos = text.rfind("1")
    if pos < 1 or pos + 7 > len(text):
        raise AddressError("not an address (no separator)")
    hrp, rest = text[:pos], text[pos + 1:]
    if any(c not in CHARSET for c in rest):
        raise AddressError("not an address (characters)")
    words = [CHARSET.index(c) for c in rest]
    const = _polymod(_expand(hrp) + words)
    if const not in (BECH32, BECH32M):
        raise AddressError("the checksum is wrong: a character is mistyped or missing")
    return hrp, words[:-6], const


def encode(hrp, data, const=BECH32M):
    words = to_words(data)
    poly = _polymod(_expand(hrp) + words + [0] * 6) ^ const
    return hrp + "1" + "".join(CHARSET[w] for w in words + [(poly >> 5 * (5 - i)) & 31 for i in range(6)])


def to_words(data):
    acc, bits, out = 0, 0, []
    for b in data:
        acc = (acc << 8) | b
        bits += 8
        while bits >= 5:
            bits -= 5
            out.append((acc >> bits) & 31)
    if bits:
        out.append((acc << (5 - bits)) & 31)
    return out


def from_words(words):
    acc, bits, out = 0, 0, bytearray()
    for w in words:
        acc = (acc << 5) | w
        bits += 5
        if bits >= 8:
            bits -= 8
            out.append((acc >> bits) & 255)
    if bits >= 5 or (acc & ((1 << bits) - 1)):
        raise AddressError("not an address (padding)")
    return bytes(out)


def classify(text):
    text = text.strip()
    if text.startswith(("mn_", "MN_")):
        hrp, words, const = decode(text)
        parts = hrp.split("_")
        if len(parts) not in (2, 3) or parts[0] != "mn":
            raise AddressError("not a Midnight address (prefix)")
        if parts[1] not in MIDNIGHT_KINDS:
            # e.g. mn_shield-esk: a secret key. Not shown back, not kept.
            raise AddressError("an mn_%s string is not an address (it may be a key: do not share it)" % parts[1][:20])
        if const != BECH32M:
            raise AddressError("not a Midnight address (Bech32, not Bech32m)")
        network = parts[2] if len(parts) == 3 else "mainnet"
        if network not in NETWORKS or network == "mainnet" and len(parts) == 3:
            raise AddressError("a Midnight address for an unknown network %r" % network[:20])
        from_words(words)
        return Address("midnight", network, MIDNIGHT_KINDS[parts[1]], text.lower())
    if text.startswith(("addr", "ADDR")):
        hrp, words, const = decode(text)
        if hrp not in ("addr", "addr_test"):
            raise AddressError("not a Cardano payment address (prefix %s)" % hrp[:20])
        if const != BECH32:
            raise AddressError("not a Cardano address (Bech32m, not Bech32)")
        data = from_words(words)
        kind, net = data[0] >> 4, data[0] & 15
        size = {0: 57, 1: 57, 2: 57, 3: 57, 6: 29, 7: 29}.get(kind)
        if kind > 7 or (size and len(data) != size) or (kind in (4, 5) and len(data) <= 29):
            raise AddressError("not a Cardano payment address (header or length)")
        if (net == 1) != (hrp == "addr") or net not in (0, 1):
            raise AddressError("a Cardano address whose prefix and network byte disagree")
        return Address("cardano", "mainnet" if net == 1 else "test", "address", text.lower())
    if text.startswith(("stake", "drep", "pool")):
        raise AddressError("a Cardano %s key or account, not a payment address" % text[:5])
    raise AddressError("not a Midnight (mn_...) or Cardano (addr...) address")


def for_network(addr, network):
    """The address, placed on `network` (the one the person gave): it must agree with what the address says."""
    if network not in NETWORKS:
        raise AddressError("--network must be one of %s" % ", ".join(NETWORKS))
    if addr.chain == "cardano":
        if network == "undeployed":
            raise AddressError("Cardano has no undeployed network")
        if (network == "mainnet") != (addr.network == "mainnet"):
            raise AddressError("this Cardano address is a %s one, not %s" % ("mainnet" if addr.network == "mainnet" else "test-network", network))
        return Address("cardano", network, addr.kind, addr.text)
    if addr.network != network:
        raise AddressError("this is a Midnight %s address, not %s" % (addr.network, network))
    return addr


def groups(text, size=6):
    """An address in groups, for comparing every character with another screen."""
    return " ".join(text[i:i + size] for i in range(0, len(text), size))
