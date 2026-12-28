from PIL import Image, ImageDraw, ImageFilter,ImageColor
import numpy as np, math,random, pathlib
from math import sin,cos,pi
out=pathlib.Path(__file__).resolve().parents[1]/'prototype'/'frames'
out.mkdir(parents=True,exist_ok=True)
W,H=1600,900
u=random.uniform
def rgb(s):return np.array(ImageColor.getrgb(s) if type(s)==str else s,dtype='f')
def mix(a,b,t):return tuple(np.clip(rgb(a)*(1-t)+rgb(b)*t,0,255).astype(np.uint8).tolist())
def col(a):return tuple(np.clip(a,0,255).astype(np.uint8).tolist())
def jitter(a,dx,dy):return [(x+u(-dx,dx),y+u(-dy,dy))for x,y in a]
def poly(a,c):g.polygon(a,c)
def line(a,c,w=1):g.line(a,c,width=max(1,int(w)),joint='curve')
def box(x,y,w,h,c):g.rectangle([x,y,x+w,y+h],fill=c)
def ellipse(x,y,w,h,c):g.ellipse((x-w,y-h,x+w,y+h),fill=c)
def noise(w,h):
 return np.asarray(Image.fromarray(np.random.standard_normal((h,w)).astype('f')).resize((W,H),Image.Resampling.BICUBIC))
def aura(cx,cy,rx,ry,c,alpha):
 global img,g
 l=max(0,int(cx-rx*3));r=min(W,int(cx+rx*3));t=max(0,int(cy-ry*3));b=min(H,int(cy+ry*3))
 if t>=b or l>=r:return
 a=np.asarray(img.crop((l,t,r,b)),dtype='f')
 y,x=np.ogrid[t:b,l:r]
 glow=np.exp(-(((x-cx)/rx)**2+((y-cy)/ry)**2))[:,:,None]*alpha
 img.paste(Image.fromarray(np.uint8(np.clip(a+glow*rgb(c),0,255))),(l,t))
 g=ImageDraw.Draw(img)
def sky(x,y,r,h,even):
 global img,g
 Y,X=np.mgrid[:H,:W].astype('f')
 Y=Y[:,:,None];X=X[:,:,None]
 grad=(Y/h+.022*noise(8,6)[:,:,None]).clip(0,1)
 opt=['#16374e','#49929a','#ffc282','#fc9061'] if not even else ['#0d203d','#245076','#d69691','#ff9266']
 arr=np.zeros((H,W,3),dtype='f')
 for i in range(3):arr[:,:,i]=np.interp(grad[:,:,0],[0,.34,.78,1],[rgb(c)[i] for c in opt])
 dist=(((X-x)/r)**2+((Y-y)/r)**2)
 amber=np.exp(-dist*.088)
 arr=arr*(1-amber*.73)+rgb('#ffb05c')*amber*.73
 arr=np.where(dist<1, rgb('#fff6c5')-np.clip((Y-y)/r,0,1)*rgb([0,19,66]),arr)
 n=sum(noise(5*2**i,10*2**i)*(.56**i)for i in range(7))
 cut=(n-0.52).clip(0,1)[:,:,None]*(.8-.28*grad)
 under=np.roll(n,9,axis=0)[:,:,None]
 cloud=rgb('#315166')+grad*rgb([185,48,25])+np.clip((under-.6)*.55,0,1)*rgb([110,88,58])
 arr=arr*(1-cut)+cut*cloud
 arr+=np.exp(-dist*.7)*rgb([52,36,20])
 img=Image.fromarray(np.uint8(arr.clip(0,255)));g=ImageDraw.Draw(img)
 for i in range(330):
  xx=u(0,W);yy=u(0,h*.95)
  if n[int(yy),int(xx)]>0.5:
   line([(xx,yy),(xx+u(6,160),yy)],mix(img.getpixel((int(xx),int(yy))),'#ffd8ad',u(.1,.55)),u(1,3))
 for i in range(70):
  xx=u(0,W);yy=u(0,h*.37)
  ellipse(xx,yy,.4,.5,mix('#355167','#f9e9c2',u(.22,.85)))
 if h<H:
  water=np.asarray(img.crop((0,h,W,H)),dtype='f').copy()
  for yy in range(h,H):
   t=(yy-h)/(H-h)
   water[yy-h]=np.array(mix('#fcaa6f','#215267',min(1,t**.6)))+noiseW[yy,:,None]*10
   water[yy-h]+=np.exp(-((np.arange(W)-x+u(-20,20))/(34+u(20,130)+t*145))**2)[:,None]*rgb([85,82,32])
  img.paste(Image.fromarray(np.uint8(water.clip(0,255))),(0,h))
  for i in range(2800):
   xx=u(0,W);yy=u(h+2,H-2);t=(yy-h)/(H-h)
   c=img.getpixel((int(xx),int(yy)))
   lit=abs(xx-x)<u(15,180)+t*96
   line([(xx,yy),(xx+u(3,12+t*100),yy)],mix(c,random.choice(['#fff9b5' if lit else '#fdceb0','#233952']),u(.08,.9 if lit else .42)),u(1,2+t*2))
def tree(x,y,h,c,side=1):
 w=h*u(.115,.22);bend=u(-.03,.05)*h
 line([(x,y),(x+bend,y-h)],c,h*.03)
 for i in range(1,int(min(h*.43,125))):
  t=u(.05,.93);xx=x+bend*(1-t);yy=y-h*(1-t)
  v=w*t**.65*u(.38,1.2)*random.choice([-1,1])
  a=[(xx,yy-h*.058),(xx+v*.6,yy),(xx+v,yy+h*.048),(xx+v*.6,yy+h*.04),(xx,yy+h*.066)]
  poly(jitter(a,h*.012,h*.012),c)
def ridge(knots,c,depth=0,trees=0,lit='#fa9461',rough=1):
 xx=np.arange(W)
 curve=np.interp(xx,*zip(*knots))
 for p in range(1,10):
  scale=2**p
  curve+=np.interp(xx,np.linspace(0,W,scale),np.random.uniform(-1,1,scale))*min(40,520/(scale**.8))*rough
 poly([(0,H+2)]+list(zip(xx.tolist(),curve.tolist()))+[(W+2,H+2)],c)
 if depth:
  for _ in range(900):
   x=int(u(1,W-1)); y=curve[x]+u(0,depth)
   dx=u(3,53);dy=u(4,76);k=1 if x<sunx else -1
   shade=mix(c,random.choice([lit,'#091422','#091422']),u(.04,.37)*(1-min(1,(y-curve[x])/depth)))
   poly([(x,y),(x+k*dx,y+u(-6,10)),(x+k*dx*.53,y+dy*.68),(x-k*dx*.5,y+dy)],shade)
 if trees:
  for _ in range(740):
   x=int(u(0,W));y=curve[x]
   if y>H+15:continue
   h=trees*u(.05,1)**2
   if h>3:tree(x,y+5,h,c)
 return curve
def lighthouse(x,y,s,light=True):
 def pts(p):return [(x+a*s,y+b*s)for a,b in p]
 def pa(p,c):poly(pts(p),c)
 def ln(p,c,w=1.5):line(pts(p),c,w*s)
 dk='#142838'; mid='#733d37'
 pa([(-38,4),(-23,-154),(24,-154),(36,4)],dk)
 pa([(-36,4),(-22,-154),(0,-154),(-7,4)],'#db8160')
 pa([(-36,4),(-22,-154),(-15,-154),(-25,4)],'#ffcb88')
 pa([(-29,-64),(-25,-100),(26,-100),(31,-64)],'#702f32')
 pa([(-29,-64),(-25,-100),(-3,-100),(-4,-64)],'#df4929')
 for b in [-20,-72,-128]:
  ln([(-5,b),(-5,b-11)],dk,5);ln([(-8,b),(-8,b-9)],'#fce291',2)
 pa([(-27,-143),(-40,-154),(40,-154),(27,-143)],dk)
 pa([(-22,-155),(-22,-188),(22,-188),(22,-155)],dk)
 pa([(-19,-156),(-19,-185),(16,-185),(16,-156)],'#fff3a2' if light else '#fda456')
 for i in [-12,0,11]:ln([(i,-156),(i,-186)],dk,2.2)
 for b in [-154,-168]:ln([(-39,b),(39,b)],dk,2)
 for a in range(-38,41,8):ln([(a,-154),(a,-168)],dk)
 pa([(-31,-186),(0,-210),(31,-186)],dk)
 pa([(-31,-186),(0,-210),(-9,-186)],'#bd5133')
 ln([(0,-224),(0,-199)],dk,2)
 pa([(-109,0),(-109,-28),(-75,-54),(-36,-29),(-36,0)],dk)
 pa([(-116,-26),(-76,-58),(-39,-35),(-33,-23)],mid)
 for a in [-96,-84,-61]:ln([(a,-11),(a,-24)],'#ffae52',6)
 for a in [55,84,156]:
  ln([(a,1),(a,-49)],dk,3);ln([(a-6,-45),(a+6,-45)],dk,2)
 ln([(55,-45),(70,-41),(84,-45),(110,-36),(137,-38),(156,-45)],dk)
 if light:
  aura(x,y-171*s,65*s,43*s,[245,141,52],.78);aura(x,y-171*s,210*s,3*s,[251,180,82],.75)
def traveller(x,y,h):
 q=h/240
 def pa(a,c):poly([(x+v*q,y+t*q) for v,t in a],c)
 def ln(a,c,w=1):line([(x+v*q,y+t*q) for v,t in a],c,w*q)
 d='#101824';r='#bb291a';o='#fe5021'; l='#ffab47'
 pa([(-28,-96),(20,-98),(23,-47),(32,-4),(40,0),(40,4),(13,4),(2,-35),(-8,-63),(-13,-37),(-19,-12),(-16,-4),(-10,1),(-11,5),(-43,5),(-41,-9),(-35,-32),(-34,-50)],d)
 ln([(20,-88),(20,-53),(24,-40),(21,-38),(30,-8)],'#ce6539',2)
 pa([(-46,-83),(-42,-140),(-39,-164),(-21,-187),(14,-188),(31,-163),(25,-128),(33,-86),(18,-90),(8,-82),(-21,-86)],r)
 pa([(-12,-171),(12,-182),(23,-161),(22,-130),(17,-114),(22,-100),(14,-96),(-20,-115)],o)
 pa([(12,-176),(29,-166),(36,-143),(33,-139),(39,-120),(34,-100),(20,-101),(14,-125),(10,-141)],o)
 pa([(33,-102),(34,-91),(31,-80),(24,-84),(20,-102)],d)
 ln([(13,-181),(29,-164),(35,-144),(32,-140),(39,-120),(34,-101)],l,3)
 ln([(17,-141),(16,-128),(24,-117),(16,-120),(19,-103),(14,-100),(19,-91)],'#922427',3)
 pa([(-13,-176),(-31,-193),(-28,-211),(-21,-231),(-8,-238),(9,-237),(22,-222),(26,-215),(18,-186),(25,-174),(7,-167)],o)
 pa([(11,-211),(22,-221),(25,-216),(21,-203),(26,-199),(22,-196),(18,-185),(23,-180),(14,-182)],d)
 pa([(-29,-206),(-21,-220),(-18,-199),(1,-188),(15,-187),(-2,-184),(6,-178),(-26,-186)],r)
 ln([(-22,-227),(-9,-237),(9,-235),(22,-222),(25,-216)],l,3)
 pa([(-18,-186),(-48,-185),(-88,-195),(-128,-180),(-153,-183),(-126,-174),(-93,-182),(-53,-163),(-20,-165)],'#e63d1b')
 ln([(-22,-178),(-63,-173),(-98,-180),(-122,-168),(-145,-166)],'#ff6a25',3)
 pa([(-45,-112),(-53,-137),(-46,-169),(-26,-180),(-9,-178),(-4,-168),(-2,-151),(-8,-112),(-24,-106)],d)
 pa([(-42,-164),(-31,-174),(-13,-171),(-8,-163),(-11,-153),(-44,-153)],'#323441')
 ln([(-5,-158),(-1,-173),(10,-175),(12,-144),(-4,-130)],d,4)
 ln([(-42,-150),(-41,-122),(-27,-117),(-14,-121)],'#364252',4)
 ln([(-31,-144),(-20,-143)],'#f2b562',4)
 ln([(33,-90),(56,2)],d,3)
def birds(x,y,s):
 for i in range(8):
  xx=x+u(-163,163)*s; yy=y+u(-60,60)*s; d=u(6,18)*s
  line([(xx-d,yy-d*.4),(xx-d*.5,yy-d*.4),(xx,yy),(xx+d*.4,yy-d*.6),(xx+d,yy-d*.9)],'#342d36',max(1,d*.17))
noiseW=noise(60,450)
def paint(i,v):
 global img,g,sunx
 seed=i*115+v*96;random.seed(seed);np.random.seed(seed)
 sunx,sy,r,hy,tx,ty,ts,px,py,ps=[
 (540,350,154,480,1220,446,.68,0,0,0),
 (1030,306,160,580,1390,532,.52,804,775,319),
 (934,293,158,505,1185,446,1.03,518,679,247),
 (460,323,204,588,930,756,3.1,0,0,0),
 (1170,361,182,520,1310,444,1.25,616,564,96),
 (810,424,106,458,483,523,1.55,961,677,142)][i]
 if v==1:sunx-=140;tx-=130;px+=60;sy-=85;r*=1.2
 if v==2:sunx+=130;px-=80;ts*=1.08;r*=.72
 sky(sunx,sy,r,hy,v==1 or (i==5 and not v))
 for j,b in enumerate(['#bb6f60','#7c5360','#3b485a']):
  end=hy+5+j*37
  c=ridge([(0,end-170),(450,end-24),(910,end-7),(1230,end-30),(1600,end-180)],b,80,0,rough=.73)
  for k in range(10):
   a=int(u(0,W));y=c[a]+u(15,28)
   line([(a,y),(a+u(12,150),y)],mix(b,'#ffc590',.42))
 if i!=3:
  ridge([(0,hy-90),(330,hy+13),(620,hy+87),(1100,hy+175),(1600,hy+225)],'#21394d',80,32,rough=.56)
  ridge([(0,hy+270),(tx-330,ty+231),(tx-118,ty+6),(tx+88,ty-9),(tx+312,ty+90),(1600,ty+14)],'#1e3043',166,24,rough=.58)
  line([(0,hy+284),(490,hy+195)],'#d69168',2)
 lighthouse(tx,ty,ts,i>=3)
 birds(724 if i!=3 else 490,229 if i!=5 else 173,1)
 if i in (0,1,2,5):
  if i==0:
   ridge([(0,392),(290,680),(990,1000),(1600,590)],'#0e1d2d',124,80,rough=.64)
  else:
   ridge([(0,520),(px-232,py+42),(px+50,py),(px+134,py+17),(px+162,py+136),(px+250,py+231),(1350,1050),(1600,710)],'#0e1b2a',114,0,rough=.48)
   poly([(px-145,py+39),(px-57,py-1),(px+38,py-7),(px+102,py+11),(px+130,py+45),(px+72,py+94),(px-111,py+106)],'#0e1b2a')
   line([(px-66,py),(px+32,py-7),(px+99,py+11)],'#d77334',3)
   traveller(px,py-4,ps)
  for k in range(103):
   x=u(-30,343 if i==1 else 233);y=u(555,834);tree(x,y,u(65,285),random.choice(['#112231','#0d1a28']))
  for k in range(3 if i!=1 else 13):
   x=u(0,155 if i!=1 else 562); tree(x,821,u(330,905),'#0b1726')
  for k in range(17):
   x=u(1460 if i!=1 else 1230,1660);tree(x,940,u(200,965 if i==1 else 425),'#0b1623')
  if i in (1,2):
   for k in range(120):
    x=u(-80,px-50);y=u(682,940)
    line([(x,y),(x+u(-18,24),y-u(3,50))],random.choice(['#0a1523','#203140','#673936']),2)
  ridge([(0,770),(px+76,966),(1350,940),(1600,763)],'#091422',0,48,rough=.35)
 if i==3:
  ridge([(0,940),(tx-380,870),(tx-211,ty-3),(tx+30,ty-41),(1600,620)],'#101c2b',150,12,rough=.38)
  for x in [1300,1430,1560]:tree(x,770,u(185,430),'#0b1726')
 if i==4:
  ridge([(0,425),(430,655),(604,920),(1240,1020),(1600,690)],'#102131',180,32,rough=.65)
  path=[]
  for x in range(0,1300,4):
   t=x/1300;y=446+124*sin(t*pi)
   path.append((x,y))
   if x%28==0:line([(x,y-36),(x,y+7)],'#101b2c',3)
  line(path,'#0c1725',10);line([(x,y-34)for x,y in path],'#141c30',4)
  for x in [280,1076]:
   line([(x+5,590),(x-4,312)],'#101a29',15)
   line([(x-60,595),(x-4,312)],'#101a29',5)
  line([(280+800*j/100,312+144*sin(j*pi/100))for j in range(101)],'#15202a',5)
  for j in range(1,20):
   x=280+j*40;line([(x,312+144*sin(j*pi/20)),(x,446+124*sin(x*pi/1300))],'#19212d',2)
  traveller(px,446+124*sin(px*pi/1300)-6,ps)
  for x in range(8,225,9):tree(x,646,u(170,600),'#0b1929')
 if v==1 or (i==5 and v==0):aura(sunx,sy,506,418,[91,30,34],.55)
 for j in range(42):
  x=u(0,W);y=u(339,876)
  if x<490 or y>700:line([(x,y),(x+u(1,7),y-u(1,6))],random.choice(['#f6a34b','#943632']),u(1,4))
 A=np.asarray(img,dtype='f');Y,X=np.mgrid[:H,:W].astype('f')
 A*=1-.24*((X/W-.5)**2+(Y/H-.5)**2)[:,:,None]*2
 A+=np.random.standard_normal((H,W,1))*3.75
 f=Image.fromarray(np.uint8(np.clip(A,0,255)))
 f.resize((1280,720),Image.Resampling.LANCZOS).save(out/f'{i+1}-{v}.webp',quality=87)
if __name__=='__main__':
 for i in [2,0,1,3,4,5]:
  for v in [0,1,2]:paint(i,v)

