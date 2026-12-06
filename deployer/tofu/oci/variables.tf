terraform {
  required_version = ">= 1.9, < 2"

  encryption {
    key_provider "pbkdf2" "order" {
      passphrase = var.state_passphrase
    }
    method "aes_gcm" "order" {
      keys = key_provider.pbkdf2.order
    }
    state {
      method   = method.aes_gcm.order
      enforced = true
    }
    plan {
      method   = method.aes_gcm.order
      enforced = true
    }
  }
}

variable "state_passphrase" {
  type      = string
  sensitive = true
}

variable "config" {
  type = object({
    order_id       = string
    name           = string
    account_id     = string
    region         = string
    zone           = string
    architecture   = string
    instance_size  = string
    instance_type  = string
    image          = string
    disk_gb        = number
    ssh_public_key = string
    cloud_init     = string
    ssh_open       = bool
    admin_cidrs    = set(string)
    inbound = list(object({
      protocol = string
      from     = number
      to       = number
      source   = string
    }))
  })

  validation {
    condition     = contains(["S", "M", "L"], var.config.instance_size)
    error_message = "Use one of the standard sizes S, M or L."
  }

  validation {
    condition = (
      (var.config.architecture == "amd64" && var.config.instance_type == "VM.Standard.E4.Flex") ||
      (var.config.architecture == "arm64" && var.config.instance_type == "VM.Standard.A1.Flex")
    )
    error_message = "The OCI shape must match the approved CPU architecture."
  }

  validation {
    condition     = var.config.admin_cidrs == toset([for rule in var.config.inbound : rule.source if rule.from == 22])
    error_message = "The SSH rule must match the approved admin CIDR."
  }

  validation {
    condition = length([for rule in var.config.inbound : rule if rule.from <= 22 && rule.to >= 22]) == 1 && alltrue([
      for rule in var.config.inbound : rule.from > 22 || rule.to < 22 || (
        rule.from == 22 && rule.to == 22 && rule.protocol == "tcp" && can(cidrnetmask(rule.source)) && endswith(rule.source, "/32")
      )
    ])
    error_message = "SSH requires a single IPv4 /32 rule."
  }
}
