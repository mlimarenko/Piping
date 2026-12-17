/**
 * Demo identities for records that more than one fixture refers to.
 *
 * The resource registry only opens rows whose `id` is a UUID, so these values
 * are canonical UUIDs rather than readable prefixes. Keeping every shared
 * identity here means the store seeds, the connections fixtures, the dataflow
 * endpoints and the prefix tree cannot drift apart.
 */

export const DEMO_SITE_AMS = { id: "00000000-0000-4000-8000-000000005001", name: "Amsterdam Edge", slug: "ams" };
export const DEMO_SITE_FRA = { id: "00000000-0000-4000-8000-000000005002", name: "Frankfurt DC", slug: "fra" };
export const DEMO_SITE_LAB = { id: "00000000-0000-4000-8000-000000005003", name: "Remote Lab", slug: "remote-lab" };

export const DEMO_TENANT_CORE = { id: "00000000-0000-4000-8000-000000005101", name: "Core Infrastructure" };
export const DEMO_TENANT_CORP = { id: "00000000-0000-4000-8000-000000005102", name: "Corporate IT" };

export const DEMO_ROLE_SERVER = {
  id: "00000000-0000-4000-8000-000000005501",
  name: "Linux Server",
  slug: "linux-server",
  custom_fields: { piping_icon: { name: "server" } },
};
export const DEMO_ROLE_JUMP = {
  id: "00000000-0000-4000-8000-000000005502",
  name: "Jump Host",
  slug: "jump-host",
  custom_fields: { piping_icon: { name: "monitor" } },
};
export const DEMO_ROLE_LAB = {
  id: "00000000-0000-4000-8000-000000005503",
  name: "Lab Workstation",
  slug: "lab-workstation",
  custom_fields: { piping_icon: { name: "laptop" } },
};
export const DEMO_ROLE_ROUTER = {
  id: "00000000-0000-4000-8000-000000005504",
  name: "Router",
  slug: "router",
  custom_fields: { piping_icon: { name: "router" } },
};
export const DEMO_ROLE_CAMERA = {
  id: "00000000-0000-4000-8000-000000005505",
  name: "CCTV Recorder",
  slug: "cctv-recorder",
  custom_fields: { piping_icon: { name: "cctv" } },
};
export const DEMO_ROLE_PATCH_PANEL = {
  id: "00000000-0000-4000-8000-000000005506",
  name: "Patch Panel",
  slug: "patch-panel",
  custom_fields: {},
};
export const DEMO_ROLE_PDU = {
  id: "00000000-0000-4000-8000-000000005507",
  name: "Power Distribution Unit",
  slug: "power-distribution-unit",
  custom_fields: {},
};

export const DEMO_DEVICE_EDGE_ROUTER = { id: "00000000-0000-4000-8001-000000000005", name: "edge-router-01" };
export const DEMO_DEVICE_WEB_PROD = { id: "00000000-0000-4000-8001-000000000001", name: "web-prod-01" };
export const DEMO_DEVICE_PATCH_PANEL = { id: "00000000-0000-4000-8000-000000005921", name: "patch-panel-01" };
export const DEMO_DEVICE_PDU = { id: "00000000-0000-4000-8000-000000005922", name: "pdu-a" };

export const DEMO_RACK_AMS = { id: "00000000-0000-4000-8000-000000005901", name: "AMS-R01" };
export const DEMO_CABLE_AMS_UPLINK = {
  id: "a8400000-0000-4000-8000-000000000003",
  label: "AMS uplink 01",
  status: "connected",
  color: "00aaff",
};

export const DEMO_DEVICE_TYPE_GENERIC = { id: "00000000-0000-4000-8000-000000005803", name: "Generic Server" };

export const DEMO_PREFIX_V4_AMS = "00000000-0000-4000-8000-000000006401";
export const DEMO_PREFIX_V4_FRA = "00000000-0000-4000-8000-000000006402";
export const DEMO_PREFIX_V4_AMS_LOWER = "00000000-0000-4000-8000-000000006411";
export const DEMO_PREFIX_V4_AMS_UPPER = "00000000-0000-4000-8000-000000006412";
export const DEMO_PREFIX_V6_AMS = "00000000-0000-4000-8000-000000006406";
