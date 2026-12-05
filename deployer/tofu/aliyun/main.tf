terraform {
  required_providers {
    alicloud = {
      source  = "aliyun/alicloud"
      version = "1.289.0"
    }
  }
}

provider "alicloud" {
  region = var.config.region
}

locals {
  tags       = { "maplayer-order" = var.config.order_id }
  marker     = "maplayer-order=${var.config.order_id}"
  app_rules  = { for i, rule in var.config.inbound : i => rule if rule.from != 22 }
  admin_rule = one([for rule in var.config.inbound : rule if rule.from == 22])
}

resource "alicloud_vpc" "order" {
  vpc_name   = var.config.name
  cidr_block = "10.54.0.0/24"
  tags       = local.tags
}

resource "alicloud_vswitch" "order" {
  vswitch_name = var.config.name
  vpc_id       = alicloud_vpc.order.id
  cidr_block   = "10.54.0.0/24"
  zone_id      = var.config.zone
  tags         = local.tags
}

resource "alicloud_security_group" "order" {
  security_group_name = var.config.name
  vpc_id              = alicloud_vpc.order.id
  tags                = local.tags
  inner_access_policy = "Drop"
}

resource "alicloud_security_group_rule" "app" {
  for_each          = local.app_rules
  type              = "ingress"
  ip_protocol       = each.value.protocol
  nic_type          = "intranet"
  policy            = "accept"
  port_range        = "${each.value.from}/${each.value.to}"
  security_group_id = alicloud_security_group.order.id
  cidr_ip           = each.value.source
  description       = local.marker
}

resource "alicloud_security_group_rule" "ssh" {
  count             = var.config.ssh_open ? 1 : 0
  type              = "ingress"
  ip_protocol       = "tcp"
  nic_type          = "intranet"
  policy            = "accept"
  port_range        = "22/22"
  security_group_id = alicloud_security_group.order.id
  cidr_ip           = local.admin_rule.source
  description       = local.marker
}

resource "alicloud_instance" "order" {
  instance_name              = var.config.name
  instance_type              = var.config.instance_type
  image_id                   = var.config.image
  instance_charge_type       = "PostPaid"
  security_groups            = [alicloud_security_group.order.id]
  vswitch_id                 = alicloud_vswitch.order.id
  internet_max_bandwidth_out = 0
  user_data                  = var.config.cloud_init
  system_disk_size           = var.config.disk_gb
  system_disk_category       = "cloud_essd"
  system_disk_encrypted      = true
  system_disk_description    = local.marker
  tags                       = local.tags
  volume_tags                = local.tags
}

resource "alicloud_eip_address" "order" {
  address_name         = var.config.name
  bandwidth            = "20"
  internet_charge_type = "PayByTraffic"
  payment_type         = "PayAsYouGo"
  tags                 = local.tags
}

resource "alicloud_eip_association" "order" {
  allocation_id = alicloud_eip_address.order.id
  instance_id   = alicloud_instance.order.id
}

resource "alicloud_oss_bucket" "backup" {
  bucket = var.config.name
  acl    = "private"
  tags   = local.tags

  server_side_encryption_rule {
    sse_algorithm = "AES256"
  }
}

output "delivery" {
  depends_on = [alicloud_eip_association.order]
  value = {
    public_ip   = alicloud_eip_address.order.ip_address
    ssh_user    = "ubuntu"
    instance_id = alicloud_instance.order.id
    resource_ids = [
      { kind = "network", id = alicloud_vpc.order.id },
      { kind = "network", id = alicloud_vswitch.order.id },
      { kind = "firewall", id = alicloud_security_group.order.id },
      { kind = "server", id = alicloud_instance.order.id },
      { kind = "public_ip", id = alicloud_eip_address.order.id },
      { kind = "disk", id = alicloud_instance.order.system_disk_id },
      { kind = "bucket", id = alicloud_oss_bucket.backup.id },
    ]
    bucket = {
      endpoint = "https://oss-${var.config.region}.aliyuncs.com"
      name     = alicloud_oss_bucket.backup.id
      access   = "oss"
    }
  }
}
