"""Original costume study for the sample only, based on the existing traveller."""
from pathlib import Path
import json
from datetime import datetime, timezone
from PIL import Image, ImageDraw
import draw_frames as art

target = Path(__file__).resolve().parents[1]/'prototype'/'character.webp'
scale = 3
paper,rule='#f0ebdf','#c7bfb3'
ink,slate,edge='#101824','#323441','#546375'
shadow,red,orange,gold='#922427','#bb291a','#fe5021','#ffab47'
canvas=Image.new('RGB',(720*scale,296*scale),paper)
g=art.g=ImageDraw.Draw(canvas)
def path(pts,c,width=0):
    points=[((x+i)*scale,(y+j)*scale) for i,j in pts]
    if width:g.line(points,c,int(width*scale),joint='curve')
    else:g.polygon(points,c)
def pack():
    path([(-24,-163),(-15,-177),(14,-177),(25,-162),(28,-114),(19,-104),(-22,-104),(-29,-115)],ink)
    path([(-22,-162),(-15,-173),(14,-173),(22,-163),(20,-151),(-20,-151)],slate)
    path([(-24,-140),(-19,-146),(19,-146),(24,-140),(22,-113),(-22,-113)],slate)
    path([(-20,-114),(-21,-137),(22,-137),(19,-114)],ink)
    path([(-7,-143),(7,-143)],gold,3)
    path([(-18,-118),(-15,-122),(15,-122),(18,-118)],edge,1)
    for i in (-16,16):path([(i,-164),(i,-149)],ink,4)
def full(back):
    for k in [-1,1]:
        def part(pts,c,w=0):path([(k*a,b) for a,b in pts],c,w)
        part([(0,-96),(26,-89),(23,-54),(30,-44),(27,-41),(32,-12),(42,-6),(42,1),(11,1),(12,-11),(8,-39),(1,-74)],ink)
        part([(20,-80),(17,-53),(24,-44),(18,-46),(24,-15),(17,-35),(12,-52)],slate)
        part([(10,-7),(28,-8),(35,-5)],edge,1)
        part([(7,-188),(35,-172),(42,-140),(40,-134),(46,-110),(39,-100),(34,-125),(29,-121),(36,-83),(0,-81),(-1,-181)],red)
        part([(2,-177),(24,-168),(29,-153),(20,-129),(25,-116),(15,-119),(29,-102),(23,-88),(2,-88)],orange)
        part([(24,-172),(35,-168),(41,-141),(36,-136),(45,-111),(34,-110),(25,-134),(29,-139)],orange)
        part([(35,-108),(45,-107),(44,-88),(38,-86),(35,-95),(32,-96)],ink)
        part([(9,-115),(23,-122),(22,-117),(9,-111)],shadow)
        part([(14,-179),(34,-170),(42,-141),(38,-136),(45,-112)],gold if k==1 else shadow,2)
    path([(-22,-172),(-25,-211),(-19,-228),(-7,-237),(9,-237),(23,-221),(26,-199),(19,-181),(29,-167),(3,-159)],orange)
    path([(-23,-207),(-17,-226),(-17,-206),(-7,-190),(12,-181),(-18,-189)],red)
    path([(-6,-236),(8,-236),(21,-223),(25,-203)],gold,2)
    if back:
        path([(-22,-196),(-10,-185),(18,-184),(29,-170),(0,-161),(-27,-170)],shadow)
        path([(-18,-181),(-65,-177),(-88,-186),(-64,-168),(-26,-154),(21,-180)],orange)
        pack()
    else:
        path([(-19,-211),(-9,-225),(9,-226),(21,-211),(16,-188),(0,-180),(-19,-193)],ink)
        path([(-14,-209),(4,-216),(3,-212),(12,-215),(15,-200),(6,-190),(-6,-190),(-14,-199)],'#f8ae75')
        for j in [-7,7]:path([(j-2,-204),(j+2,-204)],ink,2)
        path([(-18,-175),(-21,-158),(-17,-131),(-15,-119)],ink,6)
        path([(18,-175),(21,-158),(17,-131),(15,-119)],ink,6)
        path([(-20,-192),(12,-187),(22,-193),(19,-175),(-12,-165),(-22,-170)],red)
        path([(-19,-188),(13,-182),(19,-185),(-10,-171),(-22,-175)],orange)
        path([(11,-180),(23,-185),(63,-183),(80,-192),(65,-174),(44,-178),(22,-167)],'#eb441b')
        path([(0,-166),(0,-83)],shadow,2)
        for v in (-151,-137,-123,-109):path([(-3,v),(2,v)],gold,2)
x=y=0
for h in [23,81,157,259]:path([(16,h),(531,h)],rule,0.6)
path([(544,16),(544,279)],rule,1)
for x in (98,314,461):
    y=259
    if x==314:art.traveller(x*scale,y*scale,236*scale)
    else:full(x>400)
x,y=627,208
pack()
x=y=0
path([(589,113),(610,123),(648,117),(671,101),(665,124),(638,138),(602,134)],red)
path([(589,113),(610,123),(648,117),(635,125),(599,127)],orange)
for i,c in enumerate([ink,slate,shadow,red,orange,gold]):
    a=574+i*18
    path([(a,170),(a+17,170),(a+17,196),(a,196)],c)
for a,b in [(72,124),(288,340),(435,487),(601,653)]:path([(a,278),(b,278)],'#87796b',1)
canvas.resize((1440,592),Image.Resampling.LANCZOS).save(target,quality=94)
target.with_suffix('.webp.json').write_text(json.dumps(dict(prompt='Original character turnaround of A Yao in an orange coat, front, profile, back, pack and scarf. Pillow illustration by tools/draw_sheet.py using the sample traveller in tools/draw_frames.py.',createdAt=datetime.now(timezone.utc).isoformat()),indent=2),encoding='utf-8')
