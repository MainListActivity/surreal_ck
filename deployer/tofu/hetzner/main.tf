terraform {
  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "1.58.0"
    }
    minio = {
      source  = "aminueza/minio"
      version = "3.48.1"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "4.1.0"
    }
  }
}

provider "minio" {
  minio_server        = local.bucket_host
  minio_region        = var.config.region
  minio_ssl           = true
  skip_bucket_tagging = true
}

locals {
  labels      = { "maplayer-order" = var.config.order_id }
  bucket_host = "${var.config.region}.your-objectstorage.com"
  rules       = [for rule in var.config.inbound : rule if rule.from != 22 || var.config.ssh_open]
}

resource "hcloud_network" "order" {
  name     = var.config.name
  ip_range = "10.54.0.0/24"
  labels   = local.labels
}

resource "hcloud_network_subnet" "order" {
  network_id   = hcloud_network.order.id
  network_zone = "eu-central"
  ip_range     = "10.54.0.0/24"
  type         = "cloud"
}

resource "hcloud_firewall" "order" {
  name   = var.config.name
  labels = local.labels
  dynamic "rule" {
    for_each = local.rules
    content {
      direction   = "in"
      protocol    = rule.value.protocol
      port        = rule.value.from == rule.value.to ? tostring(rule.value.from) : "${rule.value.from}-${rule.value.to}"
      source_ips  = [rule.value.source]
      description = "maplayer-order=${var.config.order_id}"
    }
  }
}

resource "hcloud_primary_ip" "order" {
  name          = var.config.name
  type          = "ipv4"
  assignee_type = "server"
  location      = var.config.zone
  auto_delete   = false
  labels        = local.labels
}

resource "tls_private_key" "host" {
  algorithm = "ED25519"
}

data "hcloud_server_type" "order" {
  name = var.config.instance_type
}

resource "hcloud_server" "order" {
  name         = var.config.name
  server_type  = data.hcloud_server_type.order.name
  location     = var.config.zone
  image        = var.config.image
  labels       = local.labels
  firewall_ids = [hcloud_firewall.order.id]
  user_data = "#cloud-config\n${yamlencode(merge(yamldecode(var.config.cloud_init), {
    ssh_keys = { ed25519_private = tls_private_key.host.private_key_openssh, ed25519_public = trimspace(tls_private_key.host.public_key_openssh) }
  }))}"

  public_net {
    ipv4_enabled = true
    ipv4         = hcloud_primary_ip.order.id
    ipv6_enabled = false
  }
  network {
    network_id = hcloud_network_subnet.order.network_id
  }

  lifecycle {
    precondition {
      condition     = data.hcloud_server_type.order.disk >= var.config.disk_gb
      error_message = "The server type must include the approved minimum root disk size."
    }
  }
}

resource "minio_s3_bucket" "backup" {
  bucket        = var.config.name
  acl           = "private"
  force_destroy = false
}

output "ssh_host_key" {
  value = trimspace(tls_private_key.host.public_key_openssh)
}

output "delivery" {
  value = {
    public_ip   = hcloud_primary_ip.order.ip_address
    ssh_user    = "ubuntu"
    instance_id = hcloud_server.order.id
    resource_ids = [
      { kind = "network", id = hcloud_network.order.id },
      { kind = "firewall", id = hcloud_firewall.order.id },
      { kind = "server", id = hcloud_server.order.id },
      { kind = "public_ip", id = hcloud_primary_ip.order.id },
      { kind = "bucket", id = minio_s3_bucket.backup.id },
    ]
    bucket = {
      endpoint = "https://${local.bucket_host}"
      name     = minio_s3_bucket.backup.id
      access   = "s3"
    }
  }
}
