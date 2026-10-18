"""Deterministic mock data: Indian SME trading parties, GST invoices and purchase orders.

Mostly small documents (3-40 rows) with a few deliberately large ones so the large-document
paths are visible: 600 / 800 / 1,200 / 2,000 rows render (the bigger ones one at a time), and a
3,500-row invoice is refused by the PDF service with a clear message.
"""
from __future__ import annotations

import datetime as dt
import random

from django.conf import settings
from django.db import transaction

from .models import Invoice, InvoiceItem, Party, PurchaseOrder, PurchaseOrderItem

NAMES = [
    ("Kaveri Engineering Works", "Pune", "Maharashtra", "27"),
    ("Sundaram Fasteners & Tools", "Chennai", "Tamil Nadu", "33"),
    ("Bharat Hydraulics Pvt. Ltd.", "Ahmedabad", "Gujarat", "24"),
    ("Omkar Polymers", "Thane", "Maharashtra", "27"),
    ("Vishwakarma Tooling Co.", "Rajkot", "Gujarat", "24"),
    ("Gujarat Alloy Castings", "Vadodara", "Gujarat", "24"),
    ("Annapurna Packaging Industries", "Nashik", "Maharashtra", "27"),
    ("Mahalaxmi Steel Traders", "Kolhapur", "Maharashtra", "27"),
    ("Rudra Electricals", "Bengaluru", "Karnataka", "29"),
    ("Nandi Bearings & Spares", "Mysuru", "Karnataka", "29"),
    ("Patel Brothers Hardware", "Surat", "Gujarat", "24"),
    ("Deccan Industrial Gases", "Hyderabad", "Telangana", "36"),
    ("Shakti Pumps & Motors", "Coimbatore", "Tamil Nadu", "33"),
    ("Lotus Cables India", "Noida", "Uttar Pradesh", "09"),
    ("Kohinoor Abrasives", "Jaipur", "Rajasthan", "08"),
    ("Ganga Chemicals Pvt. Ltd.", "Kolkata", "West Bengal", "19"),
    ("Arvind Precision Components", "Pune", "Maharashtra", "27"),
    ("Jai Hind Auto Parts", "Ludhiana", "Punjab", "03"),
    ("Chennai Valve Works", "Chennai", "Tamil Nadu", "33"),
    ("Himalaya Lubricants", "Delhi", "Delhi", "07"),
    ("Sagar Rubber Products", "Kochi", "Kerala", "32"),
    ("Bhavani Forgings", "Aurangabad", "Maharashtra", "27"),
    ("Trident Fabricators", "Faridabad", "Haryana", "06"),
    ("Navkar Industrial Supplies", "Indore", "Madhya Pradesh", "23"),
    ("Sai Samarth Engineering", "Pimpri-Chinchwad", "Maharashtra", "27"),
]
PRODUCTS = [
    "Stainless steel hex bolt M12 x 60 mm, grade A2-70",
    "Industrial bearing 6205-2RS, sealed, deep groove",
    "Hydraulic hose assembly 1/2 in, 3000 PSI, with JIC fittings",
    "MS flat bar 50 x 6 mm, hot rolled, 6 m length",
    "Copper lug 35 sq mm, tinned, crimp type",
    "Solenoid valve 24 V DC, 2/2 way, brass body",
    "V-belt B-68, oil resistant",
    "Cotton waste cloth, white, bale of 10 kg",
    "Gate valve 2 in, cast iron, flanged PN16",
    "Welding electrode E6013, 3.15 mm, 5 kg pack",
    "Cutting oil, soluble, 20 litre drum",
    "Proximity sensor M18, PNP, 8 mm range",
    "Allen key set, 9 pieces, chrome vanadium",
    "Teflon sealing tape 12 mm x 10 m",
    "Flexible coupling, jaw type, 28 mm bore",
    "Safety shoes, steel toe, size 8-10",
]
UNITS = ["NOS", "KG", "MTR", "SET", "BOX"]
GST = [5, 12, 18, 28]
LARGE_INVOICES = {900: 600, 901: 1200, 902: 3500}  # 902 exceeds the service's 3,000-row cap
LARGE_POS = {950: 800, 951: 2000}


def _gstin(rng: random.Random, state_code: str) -> str:
    letters = "ABCDEFGHJKLMNPQRSTUVWXYZ"
    pan = "".join(rng.choice(letters) for _ in range(5)) + f"{rng.randint(1000, 9999)}" + rng.choice(letters)
    return f"{state_code}{pan}1Z{rng.choice('0123456789ABCDEFGH')}"


def _rows(rng: random.Random, n: int, model, fk_name: str, fk) -> list:
    out = []
    for i in range(1, n + 1):
        out.append(model(**{fk_name: fk}, line_no=i, description=rng.choice(PRODUCTS),
                         hsn=f"{rng.randint(7300, 8299)}90", qty=rng.randint(1, 200), unit=rng.choice(UNITS),
                         rate_paise=rng.randint(5_000, 2_000_000), discount_pct=rng.choice([0, 0, 0, 2, 5, 10]),
                         gst_rate_pct=rng.choice(GST)))
    return out


def _row_count(rng: random.Random) -> int:
    r = rng.random()
    return rng.randint(3, 12) if r < 0.55 else rng.randint(13, 25) if r < 0.85 else rng.randint(26, 40)


@transaction.atomic
def seed(reset: bool = False) -> dict:
    if reset:
        Invoice.objects.all().delete()
        PurchaseOrder.objects.all().delete()
        Party.objects.all().delete()
    if Invoice.objects.exists():
        return {"seeded": False, "invoices": Invoice.objects.count(), "purchase_orders": PurchaseOrder.objects.count()}

    rng = random.Random(2026)
    parties = []
    for name, city, state, code in NAMES:
        parties.append(Party.objects.create(
            name=name, gstin=_gstin(rng, code), state=state, state_code=code,
            address_lines=[f"{rng.randint(1, 400)}, {rng.choice(['MIDC', 'Industrial Estate', 'GIDC', 'Phase II'])} {city}", f"{city}, {state} {rng.randint(110000, 700000)}"],
        ))

    start = dt.date(2026, 8, 1)
    span = (dt.date(2026, 10, 12) - start).days

    def make_invoice(n: int, rows: int) -> None:
        buyer = rng.choice(parties)
        inv = Invoice.objects.create(number=f"INV/2026-27/{n:06d}", date=start + dt.timedelta(days=rng.randint(0, span)),
                                     buyer=buyer, place_of_supply=f"{buyer.state} ({buyer.state_code})")
        InvoiceItem.objects.bulk_create(_rows(rng, rows, InvoiceItem, "invoice", inv), batch_size=1000)

    def make_po(n: int, rows: int) -> None:
        vendor = rng.choice(parties)
        d = start + dt.timedelta(days=rng.randint(0, span))
        po = PurchaseOrder.objects.create(
            number=f"PO/2026-27/{n:06d}", date=d, expected_delivery=d + dt.timedelta(days=rng.randint(7, 30)), vendor=vendor,
            payment_terms=rng.choice(["30 days from receipt of goods", "45 days from invoice date", "Advance 30%, balance on delivery"]),
            delivery_terms=rng.choice(["Delivery at buyer premises", "Ex-works; freight to pay", "Door delivery, transit insurance in vendor scope"]),
            notes=["Quote the PO number on every invoice and challan.", "Material to be supplied with test certificates."],
        )
        PurchaseOrderItem.objects.bulk_create(_rows(rng, rows, PurchaseOrderItem, "purchase_order", po), batch_size=1000)

    for n in range(101, 221):
        make_invoice(n, _row_count(rng))
    for n, rows in LARGE_INVOICES.items():
        make_invoice(n, rows)
    for n in range(201, 261):
        make_po(n, _row_count(rng))
    for n, rows in LARGE_POS.items():
        make_po(n, rows)
    return {"seeded": True, "invoices": Invoice.objects.count(), "purchase_orders": PurchaseOrder.objects.count(),
            "company": settings.OUR_COMPANY["name"]}
