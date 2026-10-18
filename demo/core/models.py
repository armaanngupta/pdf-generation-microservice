from django.db import models


class Party(models.Model):
    name = models.CharField(max_length=200)
    gstin = models.CharField(max_length=20)
    address_lines = models.JSONField(default=list)
    state = models.CharField(max_length=60)
    state_code = models.CharField(max_length=4)

    def __str__(self) -> str:
        return self.name


class LineItemBase(models.Model):
    """Money is integer paise; rates are whole percentages. No floats anywhere near a ledger."""

    line_no = models.PositiveIntegerField()
    description = models.CharField(max_length=500)
    hsn = models.CharField(max_length=12)
    qty = models.PositiveIntegerField()
    unit = models.CharField(max_length=12)
    rate_paise = models.PositiveBigIntegerField()
    discount_pct = models.PositiveSmallIntegerField(default=0)
    gst_rate_pct = models.PositiveSmallIntegerField(default=18)

    class Meta:
        abstract = True
        ordering = ["line_no"]


class Invoice(models.Model):
    number = models.CharField(max_length=64, unique=True)
    date = models.DateField()
    buyer = models.ForeignKey(Party, on_delete=models.PROTECT, related_name="invoices")
    place_of_supply = models.CharField(max_length=80)
    created_at = models.DateTimeField(auto_now_add=True)
    # The staleness signal: bumped on every edit. A snapshot records it per document.
    updated_at = models.DateTimeField(auto_now=True)


class InvoiceItem(LineItemBase):
    invoice = models.ForeignKey(Invoice, on_delete=models.CASCADE, related_name="items")


class PurchaseOrder(models.Model):
    number = models.CharField(max_length=64, unique=True)
    date = models.DateField()
    expected_delivery = models.DateField()
    vendor = models.ForeignKey(Party, on_delete=models.PROTECT, related_name="purchase_orders")
    payment_terms = models.CharField(max_length=300)
    delivery_terms = models.CharField(max_length=300)
    notes = models.JSONField(default=list)
    prepared_by = models.CharField(max_length=100, default="Purchase Dept.")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)


class PurchaseOrderItem(LineItemBase):
    purchase_order = models.ForeignKey(PurchaseOrder, on_delete=models.CASCADE, related_name="items")


class Generation(models.Model):
    """One user action ("generate these PDFs"): what was snapshotted, when, and where it went."""

    KINDS = [("single", "single"), ("bulk", "bulk")]
    action_id = models.CharField(max_length=64, unique=True)  # also the PDF service Idempotency-Key
    kind = models.CharField(max_length=10, choices=KINDS)
    request_id = models.CharField(max_length=64, blank=True)  # the PDF service's request id
    captured_at = models.DateTimeField()
    created_at = models.DateTimeField(auto_now_add=True)


class GenerationItem(models.Model):
    generation = models.ForeignKey(Generation, on_delete=models.CASCADE, related_name="items")
    record_type = models.CharField(max_length=10)  # 'invoice' | 'po'
    record_id = models.BigIntegerField()
    number = models.CharField(max_length=64)
    # updated_at of the record AT SNAPSHOT TIME: if the record is newer now, the PDF is stale.
    source_updated_at = models.DateTimeField()

    class Meta:
        indexes = [models.Index(fields=["record_type", "record_id", "-id"])]
