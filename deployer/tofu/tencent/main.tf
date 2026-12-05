terraform {
  required_providers {
    tencentcloud = {
      source  = "tencentcloudstack/tencentcloud"
      version = "1.83.36"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "4.1.0"
    }
  }
}

provider "tencentcloud" {
  region = var.config.region
}

locals {
  tags  = { "maplayer-order" = var.config.order_id }
  rules = [for rule in var.config.inbound : rule if rule.from != 22 || var.config.ssh_open]
}

resource "tencentcloud_vpc" "order" {
  name       = var.config.name
  cidr_block = "10.54.0.0/24"
  tags       = local.tags
}

resource "tencentcloud_subnet" "order" {
  name              = var.config.name
  vpc_id            = tencentcloud_vpc.order.id
  cidr_block        = "10.54.0.0/24"
  availability_zone = var.config.zone
  tags              = local.tags
}

resource "tencentcloud_security_group" "order" {
  name        = var.config.name
  description = "maplayer-order=${var.config.order_id}"
  tags        = local.tags
}

resource "tencentcloud_security_group_rule_set" "order" {
  security_group_id = tencentcloud_security_group.order.id

  dynamic "ingress" {
    for_each = local.rules
    content {
      action      = "ACCEPT"
      protocol    = upper(ingress.value.protocol)
      port        = ingress.value.from == ingress.value.to ? tostring(ingress.value.from) : "${ingress.value.from}-${ingress.value.to}"
      cidr_block  = ingress.value.source
      description = "maplayer-order=${var.config.order_id}"
    }
  }

  egress {
    action     = "ACCEPT"
    cidr_block = "0.0.0.0/0"
    protocol   = "ALL"
    port       = "ALL"
  }
}

resource "tls_private_key" "host" {
  algorithm = "ED25519"
}

resource "tencentcloud_instance" "order" {
  instance_name           = var.config.name
  availability_zone       = var.config.zone
  vpc_id                  = tencentcloud_vpc.order.id
  subnet_id               = tencentcloud_subnet.order.id
  orderly_security_groups = [tencentcloud_security_group.order.id]
  instance_type           = var.config.instance_type
  image_id                = var.config.image
  instance_charge_type    = "POSTPAID_BY_HOUR"
  system_disk_type        = "CLOUD_SSD"
  system_disk_size        = var.config.disk_gb
  system_disk_encrypt     = true
  allocate_public_ip      = false
  user_data_raw = "#cloud-config\n${yamlencode(merge(yamldecode(var.config.cloud_init), {
    ssh_keys = { ed25519_private = tls_private_key.host.private_key_openssh, ed25519_public = trimspace(tls_private_key.host.public_key_openssh) }
  }))}"
  tags = local.tags

  depends_on = [tencentcloud_security_group_rule_set.order]
}

resource "tencentcloud_eip" "order" {
  name                       = var.config.name
  internet_charge_type       = "TRAFFIC_POSTPAID_BY_HOUR"
  internet_max_bandwidth_out = 20
  tags                       = local.tags
}

resource "tencentcloud_eip_association" "order" {
  eip_id      = tencentcloud_eip.order.id
  instance_id = tencentcloud_instance.order.id
}

resource "tencentcloud_cos_bucket" "backup" {
  bucket               = "${var.config.name}-${var.config.account_id}"
  acl                  = "private"
  force_clean          = false
  encryption_algorithm = "AES256"
  tags                 = local.tags
}

output "ssh_host_key" {
  value = trimspace(tls_private_key.host.public_key_openssh)
}

output "delivery" {
  depends_on = [tencentcloud_eip_association.order]
  value = {
    public_ip   = tencentcloud_eip.order.public_ip
    ssh_user    = "ubuntu"
    instance_id = tencentcloud_instance.order.id
    resource_ids = [
      { kind = "network", id = tencentcloud_vpc.order.id },
      { kind = "network", id = tencentcloud_subnet.order.id },
      { kind = "firewall", id = tencentcloud_security_group.order.id },
      { kind = "server", id = tencentcloud_instance.order.id },
      { kind = "public_ip", id = tencentcloud_eip.order.id },
      { kind = "disk", id = tencentcloud_instance.order.system_disk_id },
      { kind = "bucket", id = tencentcloud_cos_bucket.backup.id },
    ]
    bucket = {
      endpoint = "https://cos.${var.config.region}.myqcloud.com"
      name     = tencentcloud_cos_bucket.backup.id
      access   = "cos"
    }
  }
}
