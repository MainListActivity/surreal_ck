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
    storage_name   = string
    account_id     = string
    region         = string
    zone           = string
    instance_type  = string
    image          = string
    disk_gb        = number
    ssh_public_key = string
    cloud_init     = string
    ssh_open       = bool
    inbound = list(object({
      protocol = string
      from     = number
      to       = number
      source   = string
    }))
  })

  validation {
    condition = length([for rule in var.config.inbound : rule if rule.from <= 22 && rule.to >= 22]) == 1 && alltrue([
      for rule in var.config.inbound : rule.from > 22 || rule.to < 22 || (
        rule.from == 22 && rule.to == 22 && rule.protocol == "tcp" && can(cidrnetmask(rule.source)) && endswith(rule.source, "/32")
      )
    ])
    error_message = "SSH requires a single IPv4 /32 rule."
  }
}
