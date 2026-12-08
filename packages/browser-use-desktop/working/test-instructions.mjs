import test from 'node:test';
import assert from 'node:assert/strict';
import {workingInstructions} from './instructions.mjs';
test('instructions describe enabled capabilities without advertising unavailable alternatives',()=>{
 const pointer=workingInstructions({allowedInteractions:['click_xy','drag_xy','press','scroll','wait']});
 assert.match(pointer,/Coordinates are pixels/);assert.doesNotMatch(pointer,/Python:|bu\.type|References such as/);
 const python=workingInstructions({allowedInteractions:['code']});
 assert.match(python,/bu and js are already available/);assert.match(python,/bu\.type also selects/);assert.doesNotMatch(python,/Coordinates are pixels|import browser_api|script action/);
 const ax=workingInstructions({allowedInteractions:['click','type','select']});
 assert.match(ax,/References such as/);assert.doesNotMatch(ax,/Python:|Coordinates are pixels/);
});

test('readable action fields expose coordinate and code interfaces without relying on decoding grammar',()=>{
 const text=workingInstructions();
 assert.match(text,/- drag_xy: x1: number, y1: number, x2: number, y2: number/);
 assert.match(text,/- drag: from: current-ref, to: current-ref/);
 assert.match(text,/code action runs Python/);
 assert.match(text,/script action runs JavaScript/);
 const pointer=workingInstructions({allowedInteractions:['drag_xy']});
 assert.match(pointer,/- drag_xy:/);assert.doesNotMatch(pointer,/- code:|- drag:/);
});
