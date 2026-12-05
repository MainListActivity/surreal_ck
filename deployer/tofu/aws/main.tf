terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.9.0"
    }
  }
}

provider "aws" {
  region              = var.config.region
  allowed_account_ids = [var.config.account_id]
}

locals {
  tags       = { "maplayer-order" = var.config.order_id, Name = var.config.name }
  bucket     = "${var.config.name}-${var.config.account_id}"
  app_rules  = { for i, rule in var.config.inbound : i => rule if rule.from != 22 }
  admin_rule = one([for rule in var.config.inbound : rule if rule.from == 22])
}

resource "aws_vpc" "order" {
  cidr_block           = "10.54.0.0/24"
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = local.tags
}

resource "aws_subnet" "order" {
  vpc_id            = aws_vpc.order.id
  cidr_block        = aws_vpc.order.cidr_block
  availability_zone = var.config.zone
  tags              = local.tags
}

resource "aws_internet_gateway" "order" {
  vpc_id = aws_vpc.order.id
  tags   = local.tags
}

# The main route table is owned by this VPC and disappears with it.
resource "aws_default_route_table" "order" {
  default_route_table_id = aws_vpc.order.default_route_table_id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.order.id
  }
  tags = local.tags
}

resource "aws_security_group" "order" {
  name   = var.config.name
  vpc_id = aws_vpc.order.id
  tags   = local.tags
}

resource "aws_vpc_security_group_ingress_rule" "app" {
  for_each          = local.app_rules
  security_group_id = aws_security_group.order.id
  cidr_ipv4         = each.value.source
  ip_protocol       = each.value.protocol
  from_port         = each.value.from
  to_port           = each.value.to
  tags              = local.tags
}

resource "aws_vpc_security_group_ingress_rule" "ssh" {
  count             = var.config.ssh_open ? 1 : 0
  security_group_id = aws_security_group.order.id
  cidr_ipv4         = local.admin_rule.source
  ip_protocol       = "tcp"
  from_port         = 22
  to_port           = 22
  tags              = local.tags
}

resource "aws_vpc_security_group_egress_rule" "out" {
  security_group_id = aws_security_group.order.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
  tags              = local.tags
}

resource "aws_network_interface" "order" {
  subnet_id       = aws_subnet.order.id
  security_groups = [aws_security_group.order.id]
  tags            = local.tags
}

resource "aws_instance" "order" {
  ami           = var.config.image
  instance_type = var.config.instance_type
  user_data     = var.config.cloud_init
  tags          = local.tags
  volume_tags   = local.tags

  network_interface {
    network_interface_id = aws_network_interface.order.id
    device_index         = 0
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.config.disk_gb
    encrypted             = true
    delete_on_termination = true
  }

  metadata_options {
    http_tokens = "required"
  }

  depends_on = [aws_default_route_table.order]
}

resource "aws_eip" "order" {
  domain            = "vpc"
  network_interface = aws_network_interface.order.id
  tags              = local.tags
}

resource "aws_s3_bucket" "backup" {
  bucket = local.bucket
  tags   = local.tags
}

resource "aws_s3_bucket_public_access_block" "backup" {
  bucket                  = aws_s3_bucket.backup.id
  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = true
  restrict_public_buckets = true
}

output "delivery" {
  value = {
    public_ip   = aws_eip.order.public_ip
    ssh_user    = "ubuntu"
    instance_id = aws_instance.order.id
    resource_ids = concat(
      [
        { kind = "network", id = aws_vpc.order.id },
        { kind = "network", id = aws_subnet.order.id },
        { kind = "network", id = aws_internet_gateway.order.id },
        { kind = "network", id = aws_default_route_table.order.id },
        { kind = "network", id = aws_network_interface.order.id },
        { kind = "firewall", id = aws_security_group.order.id },
        { kind = "firewall", id = aws_vpc_security_group_egress_rule.out.id },
        { kind = "server", id = aws_instance.order.id },
        { kind = "public_ip", id = aws_eip.order.id },
        { kind = "disk", id = aws_instance.order.root_block_device[0].volume_id },
        { kind = "bucket", id = aws_s3_bucket.backup.id },
      ],
      [for rule in values(aws_vpc_security_group_ingress_rule.app) : { kind = "firewall", id = rule.id }],
      [for rule in aws_vpc_security_group_ingress_rule.ssh : { kind = "firewall", id = rule.id }],
    )
    bucket = {
      endpoint = "https://${local.bucket}.s3.${var.config.region}.amazonaws.com"
      name     = aws_s3_bucket.backup.id
      access   = "s3"
    }
  }
}
