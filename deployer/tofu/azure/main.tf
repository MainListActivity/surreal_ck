terraform {
  required_providers {
    azapi = {
      source  = "azure/azapi"
      version = "2.10.0"
    }
  }
}

provider "azapi" {
  subscription_id            = var.config.account_id
  skip_provider_registration = true
}

locals {
  group_id = "/subscriptions/${var.config.account_id}/resourceGroups/${var.config.name}"
  tags     = { "maplayer-order" = var.config.order_id }
  marker   = "maplayer-order=${var.config.order_id}"
  disk_id  = "${local.group_id}/providers/Microsoft.Compute/disks/${var.config.name}"
  app_rules = [for i, rule in var.config.inbound : {
    name = "app-${i}"
    properties = {
      protocol                 = title(rule.protocol)
      sourcePortRange          = "*"
      destinationPortRange     = rule.from == rule.to ? tostring(rule.from) : "${rule.from}-${rule.to}"
      sourceAddressPrefix      = rule.source
      destinationAddressPrefix = "*"
      access                   = "Allow"
      priority                 = 200 + i
      direction                = "Inbound"
      description              = local.marker
    }
  } if rule.from != 22]
  ssh_deny = {
    name = "deny-ssh"
    properties = {
      protocol                 = "Tcp"
      sourcePortRange          = "*"
      destinationPortRange     = "22"
      sourceAddressPrefix      = "*"
      destinationAddressPrefix = "*"
      access                   = "Deny"
      priority                 = 101
      direction                = "Inbound"
      description              = local.marker
    }
  }
  admin_rule = one([for rule in var.config.inbound : rule if rule.from == 22])
}

resource "azapi_resource" "network" {
  type      = "Microsoft.Network/virtualNetworks@2024-05-01"
  name      = var.config.name
  parent_id = local.group_id
  location  = var.config.region
  tags      = local.tags
  body = {
    properties = {
      addressSpace = { addressPrefixes = ["10.54.0.0/24"] }
      subnets      = [{ name = "order", properties = { addressPrefix = "10.54.0.0/24" } }]
    }
  }
}

resource "azapi_resource" "firewall" {
  type      = "Microsoft.Network/networkSecurityGroups@2024-05-01"
  name      = var.config.name
  parent_id = local.group_id
  location  = var.config.region
  tags      = local.tags
  body      = { properties = { securityRules = concat(local.app_rules, [local.ssh_deny]) } }

  # The SSH rule is a separately managed NSG child.
  ignore_other_items_in_list = ["properties.securityRules"]
}

resource "azapi_resource" "ssh" {
  count     = var.config.ssh_open ? 1 : 0
  type      = "Microsoft.Network/networkSecurityGroups/securityRules@2024-05-01"
  name      = "delivery-ssh"
  parent_id = azapi_resource.firewall.id
  body = {
    properties = {
      protocol                 = "Tcp"
      sourcePortRange          = "*"
      destinationPortRange     = "22"
      sourceAddressPrefix      = local.admin_rule.source
      destinationAddressPrefix = "*"
      access                   = "Allow"
      priority                 = 100
      direction                = "Inbound"
      description              = local.marker
    }
  }
}

resource "azapi_resource" "ip" {
  type                   = "Microsoft.Network/publicIPAddresses@2024-05-01"
  name                   = var.config.name
  parent_id              = local.group_id
  location               = var.config.region
  tags                   = local.tags
  response_export_values = ["properties.ipAddress"]
  body = {
    sku = { name = "Standard" }
    properties = {
      publicIPAllocationMethod = "Static"
      publicIPAddressVersion   = "IPv4"
    }
  }
}

resource "azapi_resource" "nic" {
  type      = "Microsoft.Network/networkInterfaces@2024-05-01"
  name      = var.config.name
  parent_id = local.group_id
  location  = var.config.region
  tags      = local.tags
  body = {
    properties = {
      networkSecurityGroup = { id = azapi_resource.firewall.id }
      ipConfigurations = [{
        name = "primary"
        properties = {
          privateIPAllocationMethod = "Dynamic"
          publicIPAddress           = { id = azapi_resource.ip.id }
          subnet                    = { id = "${azapi_resource.network.id}/subnets/order" }
        }
      }]
    }
  }
}

resource "azapi_resource" "server" {
  type                 = "Microsoft.Compute/virtualMachines@2024-07-01"
  name                 = var.config.name
  parent_id            = local.group_id
  location             = var.config.region
  tags                 = local.tags
  ignore_null_property = true
  body = {
    zones = var.config.zone == "regional" ? null : [var.config.zone]
    properties = {
      hardwareProfile = { vmSize = var.config.instance_type }
      diagnosticsProfile = {
        bootDiagnostics = { enabled = true }
      }
      storageProfile = {
        imageReference = {
          publisher = "Canonical"
          offer     = "ubuntu-24_04-lts"
          sku       = "server"
          version   = var.config.image
        }
        osDisk = {
          name         = var.config.name
          createOption = "FromImage"
          deleteOption = "Delete"
          diskSizeGB   = var.config.disk_gb
          managedDisk  = { storageAccountType = "StandardSSD_LRS" }
        }
      }
      osProfile = {
        computerName  = var.config.name
        adminUsername = "ubuntu"
        customData    = base64encode(var.config.cloud_init)
        linuxConfiguration = {
          disablePasswordAuthentication = true
          ssh = { publicKeys = [{
            path    = "/home/ubuntu/.ssh/authorized_keys"
            keyData = var.config.ssh_public_key
          }] }
        }
      }
      networkProfile = {
        networkInterfaces = [{ id = azapi_resource.nic.id }]
      }
    }
  }
}

resource "azapi_update_resource" "disk_tags" {
  type        = "Microsoft.Compute/disks@2023-10-02"
  resource_id = local.disk_id
  body        = { tags = local.tags }
  depends_on  = [azapi_resource.server]
}

resource "azapi_resource" "storage" {
  type      = "Microsoft.Storage/storageAccounts@2023-05-01"
  name      = var.config.storage_name
  parent_id = local.group_id
  location  = var.config.region
  tags      = local.tags
  body = {
    kind = "StorageV2"
    sku  = { name = "Standard_LRS" }
    properties = {
      accessTier               = "Hot"
      allowBlobPublicAccess    = false
      allowSharedKeyAccess     = false
      supportsHttpsTrafficOnly = true
      minimumTlsVersion        = "TLS1_2"
    }
  }
}

resource "azapi_resource" "backup" {
  type      = "Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01"
  name      = "backup"
  parent_id = "${azapi_resource.storage.id}/blobServices/default"
  body      = { properties = { publicAccess = "None", metadata = { maplayer_order = var.config.order_id } } }
}

output "delivery" {
  value = {
    public_ip   = azapi_resource.ip.output.properties.ipAddress
    ssh_user    = "ubuntu"
    instance_id = azapi_resource.server.id
    resource_ids = concat(
      [
        { kind = "network", id = azapi_resource.network.id },
        { kind = "network", id = azapi_resource.nic.id },
        { kind = "firewall", id = azapi_resource.firewall.id },
        { kind = "server", id = azapi_resource.server.id },
        { kind = "public_ip", id = azapi_resource.ip.id },
        { kind = "disk", id = local.disk_id },
        { kind = "bucket", id = azapi_resource.storage.id },
        { kind = "bucket", id = azapi_resource.backup.id },
      ],
      [for rule in azapi_resource.ssh : { kind = "firewall", id = rule.id }],
    )
    bucket = {
      endpoint = "https://${var.config.storage_name}.blob.core.windows.net"
      name     = azapi_resource.backup.name
      access   = "azureblob"
    }
  }
}
