"""Integer-paise money helpers. A port of the amount-in-words logic the PDF fixtures use."""

_ONES = [
    "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve",
    "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen",
]
_TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"]


def _below_100(n: int) -> str:
    if n < 20:
        return _ONES[n]
    t, o = _TENS[n // 10], _ONES[n % 10]
    return f"{t} {o}" if o else t


def _below_1000(n: int) -> str:
    h, r = divmod(n, 100)
    parts = []
    if h:
        parts.append(f"{_ONES[h]} Hundred")
    if r:
        parts.append(_below_100(r))
    return " ".join(parts)


def amount_in_words(paise: int) -> str:
    """Indian numbering (lakh / crore): 12345678 paise -> 'One Lakh Twenty Three Thousand ... Only'."""
    rupees, ps = divmod(paise, 100)
    if rupees == 0 and ps == 0:
        return "Zero Rupees Only"
    crore, rest = divmod(rupees, 10_000_000)
    lakh, rest = divmod(rest, 100_000)
    thousand, rest = divmod(rest, 1000)
    parts = []
    if crore:
        parts.append(f"{_below_1000(crore)} Crore")
    if lakh:
        parts.append(f"{_below_100(lakh)} Lakh")
    if thousand:
        parts.append(f"{_below_100(thousand)} Thousand")
    if rest:
        parts.append(_below_1000(rest))
    out = (" ".join(parts) or "Zero") + " Rupees"  # 15 paise -> "Zero Rupees and Fifteen Paise Only"
    if ps:
        out += f" and {_below_100(ps)} Paise"
    return out + " Only"


def taxable(qty: int, rate_paise: int, discount_pct: int) -> int:
    """qty x rate less discount, rounded half up, all in integers."""
    return (qty * rate_paise * (100 - discount_pct) + 50) // 100


def tax(taxable_paise: int, rate_pct: int) -> int:
    return (taxable_paise * rate_pct + 50) // 100


def round_to_rupee(paise: int) -> int:
    return ((paise + 50) // 100) * 100
