/* 实测：广告 ad_groups/search 到底能不能查超过 90 天（决定「按年」能不能做） */
'use strict';
const fs=require('fs');
const cfg=JSON.parse(fs.readFileSync('auth-data/configs/admin.json','utf8'));
const tok=cfg.mlAccessToken;
const today='2026-11-30';
const api=(u,h={})=>fetch('https://api.mercadolibre.com'+u,{headers:{Authorization:'Bearer '+tok,...h}});
(async()=>{
  const u=await (await api('/users/me')).json();
  console.log('user',u.id,u.site_id);
  const adv=await (await api(`/advertising/advertisers?product_id=PADS&site_id=${u.site_id||'MLB'}`,{'api-version':'1'})).json();
  const id=adv.advertisers?.[0]?.advertiser_id||adv.advertisers?.[0]?.id;
  console.log('advertiser',id,JSON.stringify(adv).slice(0,160));
  const cases=[['90天','2026-09-02',today],['180天','2026-06-04',today],['334天','2025-12-31',today]];
  for(const [label,from,to] of cases){
    const qs=new URLSearchParams({date_from:from,date_to:to,metrics:'COST',limit:'50',offset:'0'});
    const r=await api(`/advertising/${u.site_id||'MLB'}/advertisers/${encodeURIComponent(id)}/product_ads/ad_groups/search?${qs}`,{'api-version':'2'});
    const t=await r.text();
    console.log(label.padEnd(6), r.status, t.slice(0,180).replace(/\s+/g,' '));
  }
})();
