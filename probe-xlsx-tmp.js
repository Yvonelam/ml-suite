const { buildProfitXlsx } = require('./lib/profit-xlsx');
const d = {
  range:{from:'2026-11-01',to:'2026-11-30'},
  fx:{rate:1,currency:'CNY',localCurrency:'BRL'},
  ads:{available:false,costLocal:null,costCny:null},
  totals:{units:10,validUnits:9,cancelledUnits:1,orders:8,revenue:100,revenueCny:150,profitCny:40,profit:26},
  series:[{series:'U3',listingCount:2,itemIds:['MLB1','MLB2'],units:10,orders:8,cancelledUnits:1,revenueCny:150,profitCny:40}],
  products:[
    {series:'U3',itemId:'MLB1',title:'Fone U3 PRETO',units:6,orders:5,cancelledUnits:0,revenueCny:90,profitCny:25},
    {series:'U3',itemId:'MLB2',title:'Fone U3 BRANCO',units:4,orders:3,cancelledUnits:1,revenueCny:60,profitCny:15},
  ],
  orders:[],
};
(async()=>{
  const buf = await buildProfitXlsx(d);
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf);
  console.log('sheets:', wb.worksheets.map(w=>w.name).join(' / '));
  const s = wb.getWorksheet('变体销量');
  if(s){ for(let i=1;i<=s.rowCount;i++) console.log(i, JSON.stringify(s.getRow(i).values)); }
})().catch(e=>{ console.error('ERR', e.message); process.exit(1); });
