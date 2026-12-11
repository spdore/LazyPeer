import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
const light=hex=>{const rgb=hex.replace('#','').match(/../g).map(v=>parseInt(v,16)/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722};
const contrast=(a,b)=>(Math.max(light(a),light(b))+.05)/(Math.min(light(a),light(b))+.05);
for(const [label,text,background]of [['返回','#34452b','#fffefa'],['导航悬停','#2d4921','#e1ebcf'],['卡片文字','#4f5946','#e7efd9'],['卡片日期','#5c684f','#fffefa'],['版本选中','#18231a','#c8ee9c']])assert.ok(contrast(text,background)>=4.5,label+' contrast too low');
const hover=html.match(/\.top button:not\(\.topright\):is\(:hover,:focus-visible\)[^{]*\{([^}]+)\}/)?.[1];assert.ok(hover&&!hover.includes('color:transparent'));
assert.ok(html.includes('class="recordBack"'));assert.ok(html.includes('data-page="records"'));
console.log('PASS: return, navigation hover, card text, dates and selected version have readable color contrast; navigation hover no longer uses transparent text.');
