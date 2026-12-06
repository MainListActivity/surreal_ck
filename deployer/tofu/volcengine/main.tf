terraform {
  required_providers {
    volcengine = {
      source  = "volcengine/volcengine"
      version = "0.0.196"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "4.1.0"
    }
  }
}

provider "volcengine" {
  region = var.config.region
}

locals {
  marker  = "maplayer-order=${var.config.order_id}"
  ssh     = one([for rule in var.config.inbound : rule if rule.from == 22])
  ingress = { for rule in var.config.inbound : "${rule.protocol}-${rule.from}" => rule if rule.from != 22 }
}

resource "volcengine_vpc" "order" {
  vpc_name     = var.config.name
  cidr_block   = "10.57.0.0/24"
  project_name = "default"
  tags {
    key   = "maplayer-order"
    value = var.config.order_id
  }
}

resource "volcengine_subnet" "order" {
  subnet_name = var.config.name
  vpc_id      = volcengine_vpc.order.id
  cidr_block  = "10.57.0.0/24"
  zone_id     = var.config.zone
  tags {
    key   = "maplayer-order"
    value = var.config.order_id
  }
}

resource "volcengine_security_group" "order" {
  security_group_name = var.config.name
  vpc_id              = volcengine_vpc.order.id
  project_name        = "default"
  tags {
    key   = "maplayer-order"
    value = var.config.order_id
  }
}

resource "volcengine_security_group_rule" "app" {
  for_each          = local.ingress
  security_group_id = volcengine_security_group.order.id
  description       = local.marker
  direction         = "ingress"
  protocol          = each.value.protocol
  cidr_ip           = each.value.source
  port_start        = each.value.from
  port_end          = each.value.to
  policy            = "accept"
}

resource "volcengine_security_group_rule" "ssh" {
  count             = var.config.ssh_open ? 1 : 0
  security_group_id = volcengine_security_group.order.id
  description       = local.marker
  direction         = "ingress"
  protocol          = "tcp"
  cidr_ip           = local.ssh.source
  port_start        = 22
  port_end          = 22
  policy            = "accept"
}

resource "volcengine_security_group_rule" "egress" {
  security_group_id = volcengine_security_group.order.id
  description       = local.marker
  direction         = "egress"
  protocol          = "all"
  cidr_ip           = "0.0.0.0/0"
  port_start        = -1
  port_end          = -1
  policy            = "accept"
}

resource "tls_private_key" "host" {
  algorithm = "ED25519"
}

resource "volcengine_ecs_instance" "order" {
  instance_name        = var.config.name
  image_id             = var.config.image
  instance_type        = var.config.instance_type
  instance_charge_type = "PostPaid"
  zone_id              = var.config.zone
  subnet_id            = volcengine_subnet.order.id
  security_group_ids   = [volcengine_security_group.order.id]
  system_volume_type   = "ESSD_PL0"
  system_volume_size   = var.config.disk_gb
  project_name         = "default"
  user_data = base64encode("#cloud-config\n${yamlencode(merge(yamldecode(var.config.cloud_init), {
    ssh_keys = { ed25519_private = tls_private_key.host.private_key_openssh, ed25519_public = trimspace(tls_private_key.host.public_key_openssh) }
  }))}")
  tags {
    key   = "maplayer-order"
    value = var.config.order_id
  }
  depends_on = [
    volcengine_security_group_rule.app,
    volcengine_security_group_rule.ssh,
    volcengine_security_group_rule.egress,
  ]
}

resource "volcengine_eip_address" "order" {
  name         = var.config.name
  billing_type = "PostPaidByTraffic"
  bandwidth    = 20
  isp          = "BGP"
  project_name = "default"
  tags {
    key   = "maplayer-order"
    value = var.config.order_id
  }
}

resource "volcengine_eip_associate" "order" {
  allocation_id = volcengine_eip_address.order.id
  instance_id   = volcengine_ecs_instance.order.id
  instance_type = "EcsInstance"
}

resource "volcengine_tos_bucket" "backup" {
  bucket_name    = var.config.name
  project_name   = "default"
  public_acl     = "private"
  enable_version = false
  tags {
    key   = "maplayer-order"
    value = var.config.order_id
  }
}

output "ssh_host_key" {
  value = trimspace(tls_private_key.host.public_key_openssh)
}

output "delivery" {
  depends_on = [volcengine_eip_associate.order]
  value = {
    public_ip   = volcengine_eip_address.order.eip_address
    ssh_user    = "ubuntu"
    instance_id = volcengine_ecs_instance.order.id
    resource_ids = [
      { kind = "network", id = volcengine_vpc.order.id },
      { kind = "network", id = volcengine_subnet.order.id },
      { kind = "firewall", id = volcengine_security_group.order.id },
      { kind = "server", id = volcengine_ecs_instance.order.id },
      { kind = "disk", id = volcengine_ecs_instance.order.system_volume_id },
      { kind = "public_ip", id = volcengine_eip_address.order.id },
      { kind = "bucket", id = volcengine_tos_bucket.backup.id },
    ]
    bucket = {
      endpoint = "https://tos-s3-${var.config.region}.volces.com"
      name     = volcengine_tos_bucket.backup.id
      access   = "s3"
    }
  }
}
