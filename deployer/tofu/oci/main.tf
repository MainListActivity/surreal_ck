terraform {
  required_providers {
    oci = {
      source  = "oracle/oci"
      version = "9.15.0"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "4.1.0"
    }
  }
}

provider "oci" {
  auth   = "APIKey"
  region = var.config.region
}

locals {
  tags   = { "maplayer-order" = var.config.order_id }
  marker = "maplayer-order=${var.config.order_id}"
  vcpus  = { S = 4, M = 8, L = 16 }
  memory = { S = 8, M = 16, L = 32 }
  rules  = [for rule in var.config.inbound : rule if rule.from != 22 || var.config.ssh_open]
}

resource "oci_core_vcn" "order" {
  compartment_id = var.config.account_id
  display_name   = var.config.name
  cidr_blocks    = ["10.56.0.0/24"]
  freeform_tags  = local.tags
}

resource "oci_core_internet_gateway" "order" {
  compartment_id = var.config.account_id
  vcn_id         = oci_core_vcn.order.id
  display_name   = var.config.name
  freeform_tags  = local.tags
}

resource "oci_core_route_table" "order" {
  compartment_id = var.config.account_id
  vcn_id         = oci_core_vcn.order.id
  display_name   = var.config.name
  freeform_tags  = local.tags
  route_rules {
    destination       = "0.0.0.0/0"
    destination_type  = "CIDR_BLOCK"
    network_entity_id = oci_core_internet_gateway.order.id
  }
}

resource "oci_core_security_list" "order" {
  compartment_id = var.config.account_id
  vcn_id         = oci_core_vcn.order.id
  display_name   = var.config.name
  freeform_tags  = local.tags

  dynamic "ingress_security_rules" {
    for_each = local.rules
    content {
      protocol    = ingress_security_rules.value.protocol == "tcp" ? "6" : "17"
      source      = ingress_security_rules.value.source
      source_type = "CIDR_BLOCK"
      stateless   = false
      description = local.marker
      dynamic "tcp_options" {
        for_each = ingress_security_rules.value.protocol == "tcp" ? [ingress_security_rules.value] : []
        content {
          min = tcp_options.value.from
          max = tcp_options.value.to
        }
      }
      dynamic "udp_options" {
        for_each = ingress_security_rules.value.protocol == "udp" ? [ingress_security_rules.value] : []
        content {
          min = udp_options.value.from
          max = udp_options.value.to
        }
      }
    }
  }

  egress_security_rules {
    protocol         = "all"
    destination      = "0.0.0.0/0"
    destination_type = "CIDR_BLOCK"
    stateless        = false
  }
}

resource "oci_core_subnet" "order" {
  compartment_id    = var.config.account_id
  vcn_id            = oci_core_vcn.order.id
  display_name      = var.config.name
  cidr_block        = "10.56.0.0/24"
  route_table_id    = oci_core_route_table.order.id
  security_list_ids = [oci_core_security_list.order.id]
  freeform_tags     = local.tags
}

resource "tls_private_key" "host" {
  algorithm = "ED25519"
}

resource "oci_core_instance" "order" {
  compartment_id       = var.config.account_id
  availability_domain  = var.config.zone
  display_name         = var.config.name
  shape                = var.config.instance_type
  freeform_tags        = local.tags
  preserve_boot_volume = false
  shape_config {
    ocpus         = local.vcpus[var.config.instance_size] / (var.config.architecture == "arm64" ? 1 : 2)
    memory_in_gbs = local.memory[var.config.instance_size]
  }
  create_vnic_details {
    subnet_id        = oci_core_subnet.order.id
    assign_public_ip = false
    freeform_tags    = local.tags
  }
  source_details {
    source_type             = "image"
    source_id               = var.config.image
    boot_volume_size_in_gbs = var.config.disk_gb
    boot_volume_vpus_per_gb = 10
  }
  metadata = {
    user_data = base64encode("#cloud-config\n${yamlencode(merge(yamldecode(var.config.cloud_init), {
      ssh_keys = { ed25519_private = tls_private_key.host.private_key_openssh, ed25519_public = trimspace(tls_private_key.host.public_key_openssh) }
    }))}")
  }
}

data "oci_core_vnic_attachments" "order" {
  compartment_id = var.config.account_id
  instance_id    = oci_core_instance.order.id
}

data "oci_core_private_ips" "order" {
  vnic_id = one([for attachment in data.oci_core_vnic_attachments.order.vnic_attachments : attachment.vnic_id if attachment.state == "ATTACHED"])
}

resource "oci_core_public_ip" "order" {
  compartment_id = var.config.account_id
  display_name   = var.config.name
  lifetime       = "RESERVED"
  private_ip_id  = one([for ip in data.oci_core_private_ips.order.private_ips : ip.id if ip.is_primary])
  freeform_tags  = local.tags
}

data "oci_objectstorage_namespace" "order" {}

resource "oci_objectstorage_bucket" "backup" {
  compartment_id = var.config.account_id
  namespace      = data.oci_objectstorage_namespace.order.namespace
  name           = var.config.name
  access_type    = "NoPublicAccess"
  freeform_tags  = local.tags
}

output "ssh_host_key" {
  value = trimspace(tls_private_key.host.public_key_openssh)
}

output "delivery" {
  value = {
    public_ip   = oci_core_public_ip.order.ip_address
    ssh_user    = "ubuntu"
    instance_id = oci_core_instance.order.id
    resource_ids = [
      { kind = "network", id = oci_core_vcn.order.id },
      { kind = "network", id = oci_core_internet_gateway.order.id },
      { kind = "network", id = oci_core_route_table.order.id },
      { kind = "network", id = oci_core_subnet.order.id },
      { kind = "firewall", id = oci_core_security_list.order.id },
      { kind = "server", id = oci_core_instance.order.id },
      { kind = "disk", id = oci_core_instance.order.boot_volume_id },
      { kind = "public_ip", id = oci_core_public_ip.order.id },
      { kind = "bucket", id = oci_objectstorage_bucket.backup.name },
    ]
    bucket = {
      endpoint = "https://${data.oci_objectstorage_namespace.order.namespace}.compat.objectstorage.${var.config.region}.oraclecloud.com"
      name     = oci_objectstorage_bucket.backup.name
      access   = "s3"
    }
  }
}
