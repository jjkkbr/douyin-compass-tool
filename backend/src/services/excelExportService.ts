import ExcelJS from 'exceljs';
import { resolveLocalImageDiskPath } from './imageDedupService.js';

export interface ProductRowForExport {
  id: number;
  product_id: string;
  register_date: string | Date;
  title: string;
  image_local_path: string;
  product_url: string;
  shop_name: string;
  sales_7d_exact: number | null;
  sales_range_text: string;
  price_text: string;
  origin_city: string;
  cost_price: string | number | null;
  warehouse: string;
  style_code: string;
  buyer_name: string;
  remark: string;
  status: string;
}

function formatDateMD(val: string | Date): string {
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val || '');
  return `${d.getMonth() + 1}.${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 导出与现有选品登记表（截图5）完全一致的带嵌入主图 Excel 文件
 */
export async function buildProductsExcelBuffer(rows: ProductRowForExport[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '抖音电商罗盘选品登记系统';
  const sheet = workbook.addWorksheet('每日上榜选品登记');

  sheet.columns = [
    { header: '日期', key: 'date', width: 11 },
    { header: '主图', key: 'image', width: 16 },
    { header: '链接', key: 'link', width: 38 },
    { header: '店铺名', key: 'shop', width: 24 },
    { header: '近7天销量', key: 'sales7d', width: 14 },
    { header: '同行销售价', key: 'price', width: 14 },
    { header: '同行发货地', key: 'origin', width: 14 },
    { header: '货品成本', key: 'cost', width: 13 },
    { header: '发货仓', key: 'warehouse', width: 14 },
    { header: '款式编码', key: 'styleCode', width: 18 },
    { header: '买手', key: 'buyer', width: 14 },
    { header: '备注', key: 'remark', width: 24 },
    { header: '已挑选安排', key: 'status', width: 15 },
  ];

  // 表头配色还原截图5风格
  const headerRow = sheet.getRow(1);
  headerRow.height = 28;
  headerRow.alignment = { vertical: 'middle', horizontal: 'center' };
  headerRow.font = { bold: true, size: 11 };

  const headerFills: Record<number, string> = {
    1: 'FFD8D8FF',
    2: 'FFD6FFFE',
    3: 'FFD6FFFE',
    4: 'FFD6FFFE',
    5: 'FFD6FFFE',
    6: 'FFD6FFFE',
    7: 'FFD6FFFE',
    8: 'FFFFA6C9', // 货品成本粉底
    9: 'FFD6FFFE',
    10: 'FFFFF59D', // 款式编码黄底
    11: 'FFFFF59D', // 买手黄底
    12: 'FFFFFFFF',
    13: 'FFFFFFFF',
  };

  for (let col = 1; col <= 13; col++) {
    const cell = headerRow.getCell(col);
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: headerFills[col] || 'FFFFFFFF' },
    };
    if (col === 12) {
      cell.font = { bold: true, size: 11, color: { argb: 'FFDC2626' } };
    }
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    };
  }

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const excelRowIdx = i + 2;
    const row = sheet.addRow({
      date: formatDateMD(r.register_date),
      image: '',
      link: `${r.product_url}\n${r.title}`,
      shop: r.shop_name,
      sales7d: r.sales_7d_exact !== null && r.sales_7d_exact !== undefined ? r.sales_7d_exact : '',
      price: (r.price_text || '').replace(/^¥/, ''),
      origin: r.origin_city || '',
      cost: r.cost_price !== null && r.cost_price !== undefined ? Number(r.cost_price) : '',
      warehouse: r.warehouse || '',
      styleCode: r.style_code || '',
      buyer: r.buyer_name || '',
      remark: r.remark || (r.sales_range_text ? `罗盘销量区间: ${r.sales_range_text}` : ''),
      status: r.status || '',
    });

    row.height = 84;
    row.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };

    for (let col = 1; col <= 13; col++) {
      row.getCell(col).border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      };
    }

    // 嵌入本地商品主图至第 2 列（主图列）
    const diskImgPath = await resolveLocalImageDiskPath(r.image_local_path);
    if (diskImgPath) {
      try {
        const imgId = workbook.addImage({
          filename: diskImgPath,
          extension: 'jpeg',
        });
        sheet.addImage(imgId, {
          tl: { col: 1.08, row: excelRowIdx - 1 + 0.06 },
          ext: { width: 96, height: 96 },
        });
      } catch {
        row.getCell(2).value = '图片加载失败';
      }
    }
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}
