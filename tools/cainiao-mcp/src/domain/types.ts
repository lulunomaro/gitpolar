export type PackageSource = "taobao" | "jd" | "cainiao";

export type FulfillmentStage =
  | "ordered"
  | "pending_shipment"
  | "shipped"
  | "in_transit"
  | "arrived";

export const FULFILLMENT_STAGE_LABELS: Record<FulfillmentStage, string> = {
  ordered: "已下单",
  pending_shipment: "待发货",
  shipped: "已发货",
  in_transit: "运输中",
  arrived: "到货"
};

export type PackageStatus =
  | "pending_shipment"
  | "in_transit"
  | "out_for_delivery"
  | "delivered"
  | "exception"
  | "unknown";

export interface PackageEvent {
  time?: string;
  description: string;
  location?: string;
}

export interface PackageRecord {
  id: string;
  source: PackageSource;
  title: string;
  status: PackageStatus;
  stage?: FulfillmentStage;
  stageLabel?: string;
  pickupCode?: string;
  pickupStation?: string;
  seller?: string;
  itemTitles?: string[];
  platformItemIds?: string[];
  closed?: boolean;
  trackingNumber?: string;
  carrier?: string;
  orderId?: string;
  packageUrl?: string;
  lastEvent?: string;
  lastUpdatedAt?: string;
  deliveredAt?: string;
  eta?: string;
  raw?: unknown;
  events: PackageEvent[];
}

export interface PackageStore {
  listPackages(): Promise<PackageRecord[]>;
  upsertPackages(records: PackageRecord[]): Promise<void>;
}

export interface GetMyPackagesInput {
  source?: PackageSource;
  status?: PackageStatus;
  stage?: FulfillmentStage;
  includeDelivered?: boolean;
}

export interface TrackPackageInput {
  packageId?: string;
  trackingNumber?: string;
  orderId?: string;
}

export interface GetDeliveredTodayInput {
  date?: Date;
}

export interface ParsePickupSmsInput {
  text: string;
  save?: boolean;
}
