from django.urls import path

from . import views

urlpatterns = [
    path("", views.index),
    path("erp/api/config", views.config),
    path("erp/api/records", views.records_list),
    path("erp/api/records/<str:rtype>/<int:rid>", views.record_detail),
    path("erp/api/generate/single", views.generate_single),
    path("erp/api/generate/bulk", views.generate_bulk),
    path("erp/api/generation/<str:action_id>", views.generation_status),
    path("erp/api/generation/<str:action_id>/manifest", views.generation_manifest),
    path("erp/api/verify", views.verify),
    path("erp/api/ops", views.ops),
    path("erp/api/stress/start", views.stress_start),
    path("erp/api/stress/stop", views.stress_stop),
    path("erp/api/stress/status", views.stress_status),
]
