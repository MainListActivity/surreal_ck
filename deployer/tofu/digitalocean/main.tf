terraform {
  required_providers {
    digitalocean = {
      source  = "digitalocean/digitalocean"
      version = "2.109.0"
    }
    restapi = {
      source  = "mastercard/restapi"
      version = "2.0.1"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "4.1.0"
    }
  }
}

provider "restapi" {
  uri                   = "https://api.digitalocean.com"
  headers               = { Authorization = "Bearer ${var.digitalocean_token}" }
  create_returns_object = true
}

locals {
  marker      = "maplayer-order=${var.config.order_id}"
  bucket_host = "${var.config.region}.digitaloceanspaces.com"
  ingress     = [for rule in var.config.inbound : rule if rule.from != 22 || var.config.ssh_open]
}

resource "digitalocean_tag" "order" {
  name = "maplayer-order-${var.config.name}"
}

resource "digitalocean_vpc" "order" {
  name        = var.config.name
  region      = var.config.region
  description = local.marker
}

resource "digitalocean_firewall" "order" {
  name = var.config.name
  tags = [digitalocean_tag.order.id]
  dynamic "inbound_rule" {
    for_each = local.ingress
    content {
      protocol         = inbound_rule.value.protocol
      port_range       = inbound_rule.value.from == inbound_rule.value.to ? tostring(inbound_rule.value.from) : "${inbound_rule.value.from}-${inbound_rule.value.to}"
      source_addresses = [inbound_rule.value.source]
    }
  }
  dynamic "outbound_rule" {
    for_each = toset(["tcp", "udp", "icmp"])
    content {
      protocol              = outbound_rule.value
      port_range            = outbound_rule.value == "icmp" ? null : "1-65535"
      destination_addresses = ["0.0.0.0/0"]
    }
  }
}

resource "tls_private_key" "host" {
  algorithm = "ED25519"
}

resource "digitalocean_volume" "order" {
  name                    = var.config.name
  region                  = var.config.region
  size                    = var.config.disk_gb
  initial_filesystem_type = "ext4"
  tags                    = [digitalocean_tag.order.id]
}

resource "digitalocean_droplet" "order" {
  name       = var.config.name
  region     = var.config.region
  size       = var.config.instance_type
  image      = var.config.image
  vpc_uuid   = digitalocean_vpc.order.id
  tags       = [digitalocean_tag.order.id]
  volume_ids = [digitalocean_volume.order.id]
  user_data = "#cloud-config\n${yamlencode(merge(yamldecode(var.config.cloud_init), {
    ssh_keys = { ed25519_private = tls_private_key.host.private_key_openssh, ed25519_public = trimspace(tls_private_key.host.public_key_openssh) }
    mounts   = [["/dev/disk/by-id/scsi-0DO_Volume_${var.config.name}", "/var/lib/surreal-ck-byoc", "ext4", "defaults,nofail,x-systemd.device-timeout=120s", "0", "2"]]
  }))}"
  depends_on = [digitalocean_firewall.order]
}

resource "restapi_object" "reserved_ip" {
  # Allocate the address for the order Droplet in a single request.
  path                      = "/v2/reserved_ips"
  id_attribute              = "reserved_ip/ip"
  data                      = jsonencode({ droplet_id = tonumber(digitalocean_droplet.order.id) })
  ignore_all_server_changes = true
}

resource "digitalocean_spaces_bucket" "backup" {
  name          = var.config.name
  region        = var.config.region
  acl           = "private"
  force_destroy = false
}

output "ssh_host_key" {
  value = trimspace(tls_private_key.host.public_key_openssh)
}

output "delivery" {
  value = {
    public_ip   = restapi_object.reserved_ip.id
    ssh_user    = "ubuntu"
    instance_id = digitalocean_droplet.order.id
    resource_ids = [
      { kind = "network", id = digitalocean_vpc.order.id },
      { kind = "firewall", id = digitalocean_firewall.order.id },
      { kind = "server", id = digitalocean_droplet.order.id },
      { kind = "disk", id = digitalocean_volume.order.id },
      { kind = "public_ip", id = restapi_object.reserved_ip.id },
      { kind = "bucket", id = digitalocean_spaces_bucket.backup.name },
      { kind = "tag", id = digitalocean_tag.order.id },
    ]
    bucket = {
      endpoint = "https://${local.bucket_host}"
      name     = digitalocean_spaces_bucket.backup.name
      access   = "s3"
    }
  }
}
