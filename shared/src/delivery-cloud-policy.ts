// 交付所需操作。授权材料与交付进程从同一份清单生成。
export const ORDER_TAG = "maplayer-order";

const awsRead = [
  "DescribeAvailabilityZones", "DescribeImages", "DescribeInstanceTypeOfferings", "DescribeInstanceTypes",
  "DescribeInstances", "DescribeInstanceAttribute", "DescribeInstanceCreditSpecifications",
  "DescribeVolumes", "DescribeAddresses", "DescribeVpcs", "DescribeVpcAttribute", "DescribeSubnets",
  "DescribeSecurityGroups", "DescribeSecurityGroupRules", "DescribeRouteTables", "DescribeInternetGateways",
  "DescribeNetworkInterfaces", "DescribeTags", "DescribeCapacityReservations",
].map(action => `ec2:${action}`);

const awsCreate = [
  "CreateVpc", "ModifyVpcAttribute", "CreateSubnet", "CreateSecurityGroup", "CreateInternetGateway",
  "AttachInternetGateway", "CreateRoute", "ReplaceRoute", "CreateNetworkInterface", "RunInstances", "AllocateAddress", "AssociateAddress",
  "AuthorizeSecurityGroupIngress", "AuthorizeSecurityGroupEgress", "RevokeSecurityGroupEgress", "CreateTags",
].map(action => `ec2:${action}`);

const awsRemove = [
  "TerminateInstances", "DeleteVolume", "ReleaseAddress", "DisassociateAddress",
  "RevokeSecurityGroupIngress", "DeleteSecurityGroup", "DeleteSubnet",
  "DeleteRoute", "DeleteRouteTable", "DeleteNetworkInterface", "DetachInternetGateway", "DeleteInternetGateway", "DeleteVpc",
].map(action => `ec2:${action}`);

const awsBucket = [
  "CreateBucket", "DeleteBucket", "GetBucketLocation", "ListBucket", "GetBucketTagging", "PutBucketTagging",
  "GetBucketPublicAccessBlock", "PutBucketPublicAccessBlock", "GetBucketAcl",
  "GetBucketOwnershipControls", "GetBucketPolicy", "GetBucketVersioning", "GetBucketCORS",
  "GetLifecycleConfiguration", "GetReplicationConfiguration", "GetEncryptionConfiguration",
  "GetBucketLogging", "GetBucketRequestPayment", "GetBucketWebsite", "GetBucketObjectLockConfiguration",
].map(action => `s3:${action}`);

const awsIdentity = ["iam:SimulatePrincipalPolicy", "iam:ListRolePolicies", "iam:ListAttachedRolePolicies"] as const;

export const awsPolicyActions = {
  regional: [...awsRead, ...awsCreate, ...awsRemove, "ec2:GetConsoleOutput", "servicequotas:GetServiceQuota"],
  bucket: awsBucket, role: awsIdentity,
} as const;

export const gcpPolicyActions = [
  "resourcemanager.projects.get", "compute.projects.get", "compute.regions.get", "compute.zones.get",
  "compute.machineTypes.get", "compute.globalOperations.get", "compute.regionOperations.get", "compute.zoneOperations.get",
  "compute.networks.create", "compute.networks.get", "compute.networks.list", "compute.networks.delete",
  "compute.subnetworks.create", "compute.subnetworks.get", "compute.subnetworks.list",
  "compute.subnetworks.use", "compute.subnetworks.useExternalIp", "compute.subnetworks.delete",
  "compute.firewalls.create", "compute.firewalls.get", "compute.firewalls.list", "compute.firewalls.delete",
  "compute.addresses.create", "compute.addresses.get", "compute.addresses.list", "compute.addresses.use",
  "compute.addresses.delete", "compute.disks.create", "compute.disks.get", "compute.disks.list",
  "compute.disks.use", "compute.disks.delete", "compute.disks.setLabels",
  "compute.instances.create", "compute.instances.get", "compute.instances.list", "compute.instances.delete",
  "compute.instances.setLabels", "compute.instances.setMetadata", "compute.instances.setTags",
  "compute.instances.getSerialPortOutput", "storage.buckets.create", "storage.buckets.get", "storage.buckets.list",
  "storage.buckets.update", "storage.buckets.delete",
] as const;

const azResources = [
  "Microsoft.Network/virtualNetworks", "Microsoft.Network/networkSecurityGroups",
  "Microsoft.Network/networkSecurityGroups/securityRules", "Microsoft.Network/networkInterfaces",
  "Microsoft.Network/publicIPAddresses", "Microsoft.Compute/virtualMachines", "Microsoft.Compute/disks",
  "Microsoft.Storage/storageAccounts", "Microsoft.Storage/storageAccounts/blobServices/containers",
];

export const azurePolicyActions = {
  group: [
    ...azResources.flatMap(resource => ["read", "write", "delete"].map(action => `${resource}/${action}`)),
    "Microsoft.Network/networkSecurityGroups/join/action", "Microsoft.Network/networkInterfaces/join/action",
    "Microsoft.Network/publicIPAddresses/join/action", "Microsoft.Network/virtualNetworks/subnets/join/action",
    "Microsoft.Network/virtualNetworks/subnets/read", "Microsoft.Compute/virtualMachines/retrieveBootDiagnosticsData/action",
    "Microsoft.Resources/subscriptions/resourceGroups/read", "Microsoft.Resources/subscriptions/resourceGroups/resources/read",
    "Microsoft.Authorization/permissions/read",
  ],
  subscription: [
    "Microsoft.Authorization/permissions/read", "Microsoft.Compute/locations/usages/read",
    "Microsoft.Compute/locations/operations/read", "Microsoft.Compute/skus/read",
    "Microsoft.Compute/locations/publishers/artifacttypes/offers/skus/versions/read",
    "Microsoft.Network/locations/usages/read", "Microsoft.Network/locations/operations/read",
    "Microsoft.Storage/locations/asyncoperations/read",
  ],
} as const;

export const aliyunPolicyActions = {
  regional: [
    ...[
      "DescribeRegions", "DescribeZones", "DescribeAvailableResource", "DescribeImages", "DescribeInstanceTypes",
      "DescribeAccountAttributes", "DescribeInstances", "DescribeInstanceAttribute", "DescribeInstanceStatus",
      "DescribeDisks", "DescribeSecurityGroups", "DescribeSecurityGroupAttribute", "DescribeNetworkInterfaces",
      "RunInstances", "StartInstance", "DeleteInstance", "DeleteDisk", "CreateSecurityGroup", "ModifySecurityGroupPolicy",
      "AuthorizeSecurityGroup", "RevokeSecurityGroup", "DeleteSecurityGroup", "TagResources", "ListTagResources",
      "GetInstanceConsoleOutput",
    ].map(action => `ecs:${action}`),
    ...[
      "CreateVpc", "DescribeVpcs", "DeleteVpc", "CreateVSwitch", "DescribeVSwitches", "DeleteVSwitch",
      "DescribeRouteTableList", "AllocateEipAddress", "DescribeEipAddresses", "AssociateEipAddress",
      "UnassociateEipAddress", "ReleaseEipAddress", "TagResources", "ListTagResources",
    ].map(action => `vpc:${action}`),
    "quotas:GetProductQuota", "sts:GetCallerIdentity",
  ],
  bucket: [
    "PutBucket", "DeleteBucket", "GetBucketAcl", "PutBucketAcl", "GetBucketInfo", "GetBucketTagging", "PutBucketTagging",
    "GetBucketEncryption", "PutBucketEncryption", "GetBucketPublicAccessBlock", "PutBucketPublicAccessBlock",
    "GetBucketVersioning", "GetBucketLogging", "GetBucketLifecycle", "GetBucketWebsite", "GetBucketCors",
    "GetBucketReferer", "GetBucketPolicy", "GetBucketReplication", "GetBucketTransferAcceleration",
  ].map(action => `oss:${action}`),
  role: ["ram:ListPoliciesForRole", "ram:GetPolicy", "ram:GetPolicyVersion"],
} as const;

export const tencentPolicyActions = {
  infrastructure: [
    ...[
      "DescribeAccountQuota", "DescribeImages", "DescribeZoneInstanceConfigInfos", "DescribeInstances",
      "DescribeInstancesAttributes", "RunInstances", "TerminateInstances",
    ].map(action => "cvm:" + action),
    ...[
      "DescribeVpcs", "CreateVpc", "DeleteVpc", "DescribeSubnets", "CreateSubnet", "DeleteSubnet",
      "DescribeSecurityGroups", "CreateSecurityGroup", "DeleteSecurityGroup", "DescribeSecurityGroupPolicies",
      "ModifySecurityGroupPolicies", "DescribeSecurityGroupAssociationStatistics", "DescribeRouteTables",
      "DescribeAddresses", "DescribeAddressQuota",
      "AllocateAddresses", "AssociateAddress", "DisassociateAddress", "ReleaseAddresses", "DescribeTaskResult",
    ].map(action => "vpc:" + action),
    "cbs:DescribeDisks", "tag:GetResources", "tag:DescribeResourceTagsByResourceIds", "tag:ModifyResourceTags",
    "cam:ListAttachedRolePolicies", "cam:GetPolicy",
  ],
  bucket: [
    "HeadBucket", "PutBucket", "DeleteBucket", "GetBucketACL", "PutBucketACL",
    "GetBucketTagging", "PutBucketTagging", "GetBucketEncryption", "PutBucketEncryption",
    "GetBucketCORS", "GetBucketLifecycle", "GetBucketVersioning", "GetBucketWebsite", "GetBucketPolicy",
    "GetBucketReplication", "GetBucketLogging", "GetBucketOrigin", "GetBucketDomain", "GetBucketAccelerate",
    "GetBucketIntelligentTiering",
  ].map(action => "cos:" + action),
} as const;

export const huaweiPolicyActions = {
  regional: [
    "ecs:cloudServerFlavors:get", "ecs:cloudServerQuotas:get", "ecs:cloudServerJobs:get",
    "ecs:cloudServers:showServer", "ecs:cloudServers:listServersDetails", "ecs:cloudServers:listServersByTag",
    "ecs:cloudServers:showServerTags", "ecs:cloudServers:showServerBlockDevice", "ecs:cloudServers:createServers",
    "ecs:cloudServers:deleteServers", "ecs:cloudServers:batchCreateServerTags",
    "ims:images:list", "evs:volumes:get",
    "vpc:vpcs:create", "vpc:vpcs:get", "vpc:vpcs:list", "vpc:vpcs:delete",
    "vpc:subnets:create", "vpc:subnets:get", "vpc:subnets:list", "vpc:subnets:delete",
    "vpc:ports:list", "vpc:ports:get",
    "vpc:securityGroups:create", "vpc:securityGroups:get", "vpc:securityGroups:list", "vpc:securityGroups:delete",
    "vpc:securityGroupRules:create", "vpc:securityGroupRules:get", "vpc:securityGroupRules:list", "vpc:securityGroupRules:delete",
    "vpc:vpcs:listTags", "vpc:vpcs:createTags", "vpc:subnets:listTags", "vpc:subnets:createTags",
    "vpc:securityGroups:listTags", "vpc:securityGroups:createTags", "vpc:quotas:list",
    "eip:publicIps:get", "eip:publicIps:list", "eip:publicIps:create", "eip:publicIps:delete",
    "eip:publicIps:update", "eip:publicIps:associateInstance", "eip:publicIps:listTags",
    "eip:publicIps:createTags", "eip:bandwidths:get",
  ],
  global: ["iam:projects:listProjects"],
  bucket: [
    "createBucket", "deleteBucket", "headBucket", "getBucketPolicy", "getBucketTagging", "putBucketTagging",
    "getEncryptionConfiguration", "getBucketVersioning", "getBucketCORS", "getLifecycleConfiguration", "getBucketLogging",
    "getBucketWebsite", "getBucketStoragePolicy", "getBucketQuota", "getBucketStorage", "getBucketCustomDomainConfiguration",
  ].map(action => "obs:bucket:" + action),
} as const;

export const ociPolicyAccess = {
  tenancy: [
    "inspect users", "inspect groups", "inspect compartments", "inspect tenancies", "read policies",
    "inspect resource-availability", "manage compute-capacity-reports",
  ],
  compartment: [
    "manage instances", "read instance-images", "read app-catalog-listing", "read volume-family", "read resource-availability",
    "manage vcns", "manage subnets", "manage internet-gateways", "manage route-tables", "manage security-lists", "manage dhcp-options",
    "inspect vnic-attachments", "use vnics", "use private-ips", "manage public-ips", "manage buckets",
  ],
} as const;

export const volcenginePolicyActions = {
  regional: [
    "ecs:DescribeAvailableResource", "ecs:DescribeImages", "ecs:DescribeInstanceTypes", "ecs:DescribeInstances",
    "ecs:RunInstances", "ecs:StopInstance", "ecs:DeleteInstance",
    "storage_ebs:DescribeVolumes",
    "vpc:DescribeVpcs", "vpc:CreateVpc", "vpc:DeleteVpc",
    "vpc:DescribeSubnets", "vpc:CreateSubnet", "vpc:DeleteSubnet",
    "vpc:DescribeSecurityGroups", "vpc:DescribeSecurityGroupAttributes",
    "vpc:CreateSecurityGroup", "vpc:DeleteSecurityGroup",
    "vpc:AuthorizeSecurityGroupIngress", "vpc:AuthorizeSecurityGroupEgress",
    "vpc:RevokeSecurityGroupIngress", "vpc:RevokeSecurityGroupEgress",
    "vpc:DescribeNetworkInterfaces", "vpc:DescribeEipAddresses", "vpc:AllocateEipAddress", "vpc:ReleaseEipAddress",
    "vpc:AssociateEipAddress", "vpc:DisassociateEipAddress", "vpc:ListTagsForResources",
  ],
  global: ["quota:ListProductQuotas"],
  bucket: [
    "tos:CreateBucket", "tos:DeleteBucket", "tos:HeadBucket",
    "tos:GetBucketACL", "tos:GetBucketVersioning", "tos:PutBucketVersioning",
    "tos:GetBucketTagging", "tos:PutBucketTagging",
  ],
} as const;

export const digitalOceanScopes = [
  "account:read", "sizes:read", "regions:read", "image:read", "spaces_key:read",
  "droplet:create", "droplet:read", "droplet:delete",
  "vpc:create", "vpc:read", "vpc:delete",
  "firewall:create", "firewall:read", "firewall:update", "firewall:delete",
  "tag:create", "tag:read", "tag:delete",
  "reserved_ip:create", "reserved_ip:read", "reserved_ip:delete",
  "block_storage:create", "block_storage:read", "block_storage:delete",
] as const;
