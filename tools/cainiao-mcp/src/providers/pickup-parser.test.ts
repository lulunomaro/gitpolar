import { describe, expect, it } from "vitest";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { startMcpHttpServer } from "../http-server.js";
import { mergePackageLists } from "./cainiao-provider.js";
import {
  enrichPackageRecord,
  extractPickupDetails,
  extractPlatformItemIdFromUrl,
  parseInterceptedPayloads,
  parseSmsToPackageRecord,
  toFulfillmentStage
} from "./pickup-parser.js";

describe("Cainiao station pickup code & 5-stage fulfillment parser", () => {
  it("classifies all 5 fulfillment stages accurately without confusing heading-to-station with arrived", () => {
    expect(toFulfillmentStage("买家已付款")).toBe("ordered");
    expect(toFulfillmentStage("等待卖家发货")).toBe("pending_shipment");
    expect(toFulfillmentStage("卖家已发货 包裹正在等待揽收")).toBe("shipped");
    expect(toFulfillmentStage("快件离开转运中心，正在发往【深圳北理莫斯科大学菜鸟驿站】")).toBe("in_transit");
    expect(toFulfillmentStage("快件已到达【深圳北理莫斯科大学菜鸟驿站】，请凭取件码 3-2-1048 取件")).toBe("arrived");
  });

  it("extracts Cainiao station pickup codes, carriers, and station names from SMS and trace text", () => {
    const sms = "【菜鸟驿站】您的圆通速递包裹(YT8923456789012)已到深圳北理莫斯科大学菜鸟驿站，请凭3-2-1048前往取件。";
    const parsed = parseSmsToPackageRecord(sms);
    expect(parsed.stage).toBe("arrived");
    expect(parsed.stageLabel).toBe("到货");
    expect(parsed.pickupCode).toBe("3-2-1048");
    expect(parsed.pickupStation).toBe("深圳北理莫斯科大学菜鸟驿站");
    expect(parsed.carrier).toBe("圆通速递");
    expect(parsed.trackingNumber).toBe("YT8923456789012");
  });

  it("merges Taobao order titles with Cainiao Guoguo MTOP pickup code payloads", () => {
    const payloads = [
      {
        data: {
          mainOrders: [
            {
              id: "41928374650001",
              seller: { shopName: "优信电子" },
              statusInfo: { text: "卖家已发货" },
              logisticsInfo: { mailNo: "SF1528394012345", cpName: "顺丰速运" },
              subOrders: [{ itemInfo: { title: "STM32H723VGT6 核心板" } }]
            }
          ]
        }
      },
      {
        data: {
          packageList: [
            {
              mailNo: "SF1528394012345",
              orderId: "41928374650001",
              cpName: "顺丰速运",
              statusDesc: "驿站待取件",
              gotCode: "A2-509",
              stationName: "生活区菜鸟驿站"
            }
          ]
        }
      }
    ];

    const records = parseInterceptedPayloads(payloads, "cainiao");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      orderId: "41928374650001",
      trackingNumber: "SF1528394012345",
      title: "STM32H723VGT6 核心板",
      seller: "优信电子",
      stage: "arrived",
      stageLabel: "到货",
      pickupCode: "A2-509",
      pickupStation: "生活区菜鸟驿站"
    });
  });

  it("preserves both pickup codes when a single order splits into two station parcels without waybill numbers", () => {
    const payloads = [
      {
        data: {
          mainOrders: [
            {
              id: "41928374659999",
              seller: { shopName: "达妙官方店" },
              statusInfo: { text: "卖家已发货" },
              subOrders: [{ itemInfo: { title: "关节电机套装" } }]
            }
          ],
          packageList: [
            { orderId: "41928374659999", statusDesc: "驿站待取件", gotCode: "1-1-1001", stationName: "北区菜鸟驿站" },
            { orderId: "41928374659999", statusDesc: "驿站待取件", gotCode: "1-2-2002", stationName: "北区菜鸟驿站" }
          ]
        }
      }
    ];
    const records = parseInterceptedPayloads(payloads, "cainiao");
    const afterMerge = mergePackageLists(records, []);
    expect(afterMerge).toHaveLength(2);
    expect(new Set(afterMerge.map((r) => r.id)).size).toBe(2);
    expect(afterMerge.map((r) => r.pickupCode).sort()).toEqual(["1-1-1001", "1-2-2002"]);
    expect(afterMerge.every((r) => r.title === "关节电机套装" && r.seller === "达妙官方店")).toBe(true);
  });

  it("extracts platform item IDs from purchase URLs and subOrders while skipping closed orders", () => {
    expect(extractPlatformItemIdFromUrl("https://item.taobao.com/item.htm?id=741852963001&spm=a21")).toBe("tb:741852963001");
    expect(extractPlatformItemIdFromUrl("https://item.jd.com/100038192012.html")).toBe("jd:100038192012");

    const payloads = [
      {
        data: {
          mainOrders: [
            {
              id: "500001",
              statusInfo: { text: "交易关闭" },
              subOrders: [{ itemInfo: { id: "999999999", title: "已取消订单商品" } }]
            },
            {
              id: "500002",
              seller: { shopName: "立创自营" },
              statusInfo: { text: "卖家已发货" },
              subOrders: [{ itemInfo: { id: "741852963001", title: "STM32F407IGH6 芯片" } }]
            }
          ],
          packageList: [
            {
              orderId: "500002",
              mailNo: "SF6666888899",
              cpName: "顺丰速运",
              statusDesc: "运输中"
            }
          ]
        }
      }
    ];
    const records = parseInterceptedPayloads(payloads, "cainiao");
    expect(records).toHaveLength(1);
    expect(records[0].trackingNumber).toBe("SF6666888899");
    expect(records[0].platformItemIds).toEqual(["tb:741852963001"]);
  });

  it("does not extract non-digit words as pickup codes", () => {
    const info = extractPickupDetails("您的快递正在派送中，请保持电话畅通");
    expect(info.pickupCode).toBeUndefined();
  });

  it("preserves delivered status as arrived when legacy cached records have no trace text", () => {
    const enriched = enrichPackageRecord({
      id: "legacy-1",
      source: "cainiao",
      title: "旧包裹",
      status: "delivered",
      events: []
    });
    expect(enriched.stage).toBe("arrived");
  });

  it("validates HTTP MCP tools/list against SDK ListToolsResultSchema and blocks cross-origin browser requests", async () => {
    const instance = startMcpHttpServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => instance.server.once("listening", () => resolve()));
    const addr = instance.server.address() as { port: number };
    try {
      const blocked = await fetch(`http://127.0.0.1:${addr.port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      });
      expect(blocked.status).toBe(403);

      const okRes = await fetch(`http://127.0.0.1:${addr.port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
      });
      expect(okRes.status).toBe(200);
      const body = (await okRes.json()) as { result: unknown };
      const parsed = ListToolsResultSchema.parse(body.result);
      expect(parsed.tools.length).toBeGreaterThanOrEqual(8);
    } finally {
      await instance.close();
    }
  });
});
