import {chromium} from 'playwright';
import {fileURLToPath} from 'node:url';
const browser=await chromium.launch({headless:true,channel:'chrome'});
try{
 const page=await browser.newPage({viewport:{width:3456,height:2304},deviceScaleFactor:1});
 await page.goto(new URL('../docs/poster/poster.html',import.meta.url).href);
 await page.evaluate(()=>document.fonts.ready);
 const overflow=await page.evaluate(()=>[...document.querySelectorAll('.col,.poster,.promise,.stat')].some(e=>e.scrollHeight>e.clientHeight+2));
 if(overflow)throw Error('Poster content overflows its layout');
 await page.pdf({path:fileURLToPath(new URL('../docs/poster/poster.pdf',import.meta.url)),preferCSSPageSize:true,printBackground:true});
}finally{await browser.close();}
console.log('Rendered docs/poster/poster.pdf. To update its preview: pdftoppm -scale-to 1800 -singlefile -png docs/poster/poster.pdf docs/poster/poster');
