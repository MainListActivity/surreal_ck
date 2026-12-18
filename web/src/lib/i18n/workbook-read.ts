import { currentLocale } from "./locale";
import { workbookReadZh } from "./workbook-read.zh";
import { workbookReadEn } from "./workbook-read.en";

export function workbookRead(language = currentLocale.current) {
  return language === "en" ? workbookReadEn : workbookReadZh;
}
