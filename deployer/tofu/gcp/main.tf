terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "7.14.0"
    }
  }
}

provider "google" {
  project = var.config.account_id
  region  = var.config.region
  zone    = var.config.zone
}

locals {
  labels     = { "maplayer-order" = var.config.order_id }
  marker     = "maplayer-order=${var.config.order_id}"
  app_rules  = [for rule in var.config.inbound : rule if rule.from != 22]
  admin_rule = one([for rule in var.config.inbound : rule if rule.from == 22])
}

resource "google_compute_network" "order" {
  name                    = var.config.name
  description             = local.marker
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "order" {
  name          = var.config.name
  description   = local.marker
  network       = google_compute_network.order.id
  ip_cidr_range = "10.54.0.0/24"
}

resource "google_compute_firewall" "app" {
  name          = "${var.config.name}-app"
  description   = local.marker
  network       = google_compute_network.order.name
  target_tags   = [var.config.name]
  source_ranges = ["0.0.0.0/0"]

  dynamic "allow" {
    for_each = { for protocol in ["tcp", "udp"] : protocol => [
      for rule in local.app_rules : "${rule.from}-${rule.to}" if rule.protocol == protocol
    ] }
    content {
      protocol = allow.key
      ports    = allow.value
    }
  }
}

resource "google_compute_firewall" "ssh" {
  count         = var.config.ssh_open ? 1 : 0
  name          = "${var.config.name}-ssh"
  description   = local.marker
  network       = google_compute_network.order.name
  target_tags   = [var.config.name]
  source_ranges = [local.admin_rule.source]

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

resource "google_compute_address" "order" {
  name   = var.config.name
  labels = local.labels
}

resource "google_compute_disk" "boot" {
  name   = var.config.name
  type   = "pd-ssd"
  size   = var.config.disk_gb
  image  = var.config.image
  labels = local.labels
}

resource "google_compute_instance" "order" {
  name         = var.config.name
  machine_type = var.config.instance_type
  labels       = local.labels
  tags         = [var.config.name]

  boot_disk {
    source      = google_compute_disk.boot.id
    auto_delete = false
  }

  network_interface {
    subnetwork = google_compute_subnetwork.order.id
    access_config {
      nat_ip = google_compute_address.order.address
    }
  }

  metadata = {
    block-project-ssh-keys = "TRUE"
    enable-oslogin         = "FALSE"
    user-data              = var.config.cloud_init
  }

  shielded_instance_config {
    enable_secure_boot = true
  }
}

resource "google_storage_bucket" "backup" {
  name                        = var.config.name
  location                    = var.config.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  labels                      = local.labels

  soft_delete_policy {
    retention_duration_seconds = 0
  }
}

output "delivery" {
  value = {
    public_ip   = google_compute_address.order.address
    ssh_user    = "ubuntu"
    instance_id = google_compute_instance.order.id
    resource_ids = concat(
      [
        { kind = "network", id = google_compute_network.order.id },
        { kind = "network", id = google_compute_subnetwork.order.id },
        { kind = "firewall", id = google_compute_firewall.app.id },
        { kind = "server", id = google_compute_instance.order.id },
        { kind = "public_ip", id = google_compute_address.order.id },
        { kind = "disk", id = google_compute_disk.boot.id },
        { kind = "bucket", id = google_storage_bucket.backup.name },
      ],
      [for rule in google_compute_firewall.ssh : { kind = "firewall", id = rule.id }],
    )
    bucket = {
      endpoint = "https://storage.googleapis.com"
      name     = google_storage_bucket.backup.name
      access   = "gcs"
    }
  }
}
