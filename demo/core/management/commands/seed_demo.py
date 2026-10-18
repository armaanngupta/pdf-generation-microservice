from django.core.management.base import BaseCommand

from core.seed import seed


class Command(BaseCommand):
    help = "Load deterministic mock invoices and purchase orders (idempotent; --reset to rebuild)."

    def add_arguments(self, parser):
        parser.add_argument("--reset", action="store_true", help="delete existing demo data first")

    def handle(self, *args, **opts):
        result = seed(reset=opts["reset"])
        self.stdout.write(self.style.SUCCESS(f"seed_demo: {result}"))
