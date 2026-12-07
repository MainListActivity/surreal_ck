import { expect, test } from "bun:test";
import { providerGuides } from "@surreal-ck/shared/delivery-cloud-authorization";
import { cloudRegions } from "@surreal-ck/shared/delivery-order";
import { DeliveryApiError, deliveryErrorMessage } from "../delivery/wizard";
import { deliveryEn } from "./delivery.en";
import { deliveryZh } from "./delivery.zh";

test("交付地区与授权字段有英文显示名，原始配置键保持稳定", () => {
  const han = /\p{Script=Han}/u;
  for (const [provider, guide] of Object.entries(providerGuides)) {
    const key = provider as keyof typeof providerGuides;
    expect(deliveryEn.guide.providerName(key, guide.name)).not.toMatch(han);
    expect(deliveryZh.guide.providerName(key, guide.name)).toBe(guide.name);
    for (const region of cloudRegions[key]) {
      expect(deliveryEn.guide.regionName(region.id, region.label)).not.toMatch(han);
      expect(deliveryZh.guide.regionName(region.id, region.label)).toBe(region.label);
    }
    for (const field of guide.fields) {
      expect(deliveryEn.guide.fieldName(key, field.key, field.label)).not.toMatch(han);
    }
  }
});

test("交付提示按照稳定错误码选择英文文案，中文沿用服务端详情", () => {
  const error = new DeliveryApiError(409, "delivery-order-conflict", "交付订单当前状态不允许此操作，请刷新后重试");
  expect(deliveryErrorMessage(error, "en", deliveryEn)).toBe(deliveryEn.apiErrors["delivery-order-conflict"]);
  expect(deliveryErrorMessage(error, "zh", deliveryZh)).toBe(error.message);
  expect(deliveryErrorMessage(new DeliveryApiError(500, "constructor", "其他错误"), "en", deliveryEn))
    .toBe(deliveryEn.wizard.requestFailed);
});
