terraform {
  required_providers {
    huaweicloud = {
      source  = "huaweicloud/huaweicloud"
      version = "1.101.0"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "4.1.0"
    }
  }
}

provider "huaweicloud" {
  region     = var.config.region
  project_id = var.config.account_id
}

locals {
  tags    = { "maplayer-order" = var.config.order_id }
  marker  = "maplayer-order=${var.config.order_id}"
  ssh     = one([for rule in var.config.inbound : rule if rule.from == 22])
  ingress = { for rule in var.config.inbound : "${rule.protocol}-${rule.from}" => rule if rule.from != 22 }
}

resource "huaweicloud_vpc" "order" {
  name = var.config.name
  cidr = "10.55.0.0/24"
  tags = local.tags
}

resource "huaweicloud_vpc_subnet" "order" {
  vpc_id            = huaweicloud_vpc.order.id
  name              = var.config.name
  cidr              = huaweicloud_vpc.order.cidr
  gateway_ip        = "10.55.0.1"
  availability_zone = var.config.zone
  tags              = local.tags
}

resource "huaweicloud_networking_secgroup" "order" {
  name                 = var.config.name
  description          = local.marker
  delete_default_rules = true
  tags                 = local.tags
}

resource "huaweicloud_networking_secgroup_rule" "app" {
  for_each          = local.ingress
  security_group_id = huaweicloud_networking_secgroup.order.id
  description       = local.marker
  direction         = "ingress"
  ethertype         = "IPv4"
  protocol          = each.value.protocol
  port_range_min    = each.value.from
  port_range_max    = each.value.to
  remote_ip_prefix  = each.value.source
}

resource "huaweicloud_networking_secgroup_rule" "ssh" {
  count             = var.config.ssh_open ? 1 : 0
  security_group_id = huaweicloud_networking_secgroup.order.id
  description       = local.marker
  direction         = "ingress"
  ethertype         = "IPv4"
  protocol          = "tcp"
  port_range_min    = 22
  port_range_max    = 22
  remote_ip_prefix  = local.ssh.source
}

resource "huaweicloud_networking_secgroup_rule" "egress" {
  security_group_id = huaweicloud_networking_secgroup.order.id
  description       = local.marker
  direction         = "egress"
  ethertype         = "IPv4"
  remote_ip_prefix  = "0.0.0.0/0"
}

resource "huaweicloud_vpc_eip" "order" {
  publicip {
    type = "5_bgp"
  }
  bandwidth {
    name        = var.config.name
    size        = 20
    share_type  = "PER"
    charge_mode = "traffic"
  }
  tags = local.tags
}

resource "tls_private_key" "host" {
  algorithm = "ED25519"
}

resource "huaweicloud_compute_instance" "order" {
  name               = var.config.name
  availability_zone  = var.config.zone
  image_id           = var.config.image
  flavor_id          = var.config.instance_type
  system_disk_type   = "GPSSD"
  system_disk_size   = var.config.disk_gb
  security_group_ids = [huaweicloud_networking_secgroup.order.id]
  eip_id             = huaweicloud_vpc_eip.order.id
  tags               = local.tags
  user_data = "#cloud-config\n${yamlencode(merge(yamldecode(var.config.cloud_init), {
    ssh_keys = { ed25519_private = tls_private_key.host.private_key_openssh, ed25519_public = trimspace(tls_private_key.host.public_key_openssh) }
  }))}"
  network {
    uuid = huaweicloud_vpc_subnet.order.id
  }
  depends_on = [
    huaweicloud_networking_secgroup_rule.app,
    huaweicloud_networking_secgroup_rule.ssh,
    huaweicloud_networking_secgroup_rule.egress,
  ]
}

resource "huaweicloud_obs_bucket" "backup" {
  bucket        = var.config.name
  acl           = "private"
  force_destroy = false
  tags          = local.tags
}

output "ssh_host_key" {
  value = trimspace(tls_private_key.host.public_key_openssh)
}

output "delivery" {
  value = {
    public_ip   = huaweicloud_vpc_eip.order.address
    ssh_user    = "ubuntu"
    instance_id = huaweicloud_compute_instance.order.id
    resource_ids = [
      { kind = "network", id = huaweicloud_vpc.order.id },
      { kind = "network", id = huaweicloud_vpc_subnet.order.id },
      { kind = "firewall", id = huaweicloud_networking_secgroup.order.id },
      { kind = "server", id = huaweicloud_compute_instance.order.id },
      { kind = "disk", id = huaweicloud_compute_instance.order.system_disk_id },
      { kind = "public_ip", id = huaweicloud_vpc_eip.order.id },
      { kind = "bucket", id = huaweicloud_obs_bucket.backup.id },
    ]
    bucket = {
      endpoint = "https://obs.${var.config.region}.myhuaweicloud.com"
      name     = huaweicloud_obs_bucket.backup.id
      access   = "obs"
    }
  }
}
