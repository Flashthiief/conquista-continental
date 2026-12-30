from PIL import Image, ImageDraw
import os
ROOT=os.path.expanduser('~/workspace/OpenFrontIO')
L=(180,180,180,255); M=(130,130,130,255); D=(70,70,70,255); T=(0,0,0,0)

def mirror(poly,cx=18):
    return [(2*cx-x,y) for x,y in poly]

def shape(d, polys, fill, outline=D):
    for p in polys:
        d.polygon(p, fill=fill, outline=outline)

def fighter():
    im=Image.new('RGBA',(37,37),T); d=ImageDraw.Draw(im)
    # wings (swept, agile) + tail fins first, fuselage over them
    wing=[(17,14),(5,23),(5,26),(16,23)]
    tail=[(17,25),(11,30),(11,32),(17,30)]
    shape(d,[wing,mirror(wing),tail,mirror(tail)],L)
    # wing mid-band panel lines
    d.line([(16,17),(7,24)],fill=M,width=2); d.line([(20,17),(29,24)],fill=M,width=2)
    # fuselage: pointed nose, narrow body
    fuse=[(18,4),(20,10),(21,18),(20,30),(16,30),(15,18),(16,10)]
    shape(d,[fuse],L)
    # spine mid band + canopy dark
    d.polygon([(18,6),(19,12),(19,27),(17,27),(17,12)],fill=M)
    d.ellipse([16,10,20,17],fill=D)
    d.ellipse([17,11,19,15],fill=M)
    # nose tip + exhaust
    d.point((18,4),fill=D); d.rectangle([17,29,19,31],fill=D)
    # wingtip pods dark
    d.rectangle([5,23,6,26],fill=D); d.rectangle([30,23,31,26],fill=D)
    return im

def bomber():
    im=Image.new('RGBA',(37,37),T); d=ImageDraw.Draw(im)
    # long straight-ish wings, slight sweep
    wing=[(16,10),(2,15),(2,24),(16,23)]
    tail=[(16,26),(8,30),(8,33),(16,32)]
    shape(d,[wing,mirror(wing),tail,mirror(tail)],L)
    # engine nacelles on wings (2 per side): dark pods w/ mid core
    for cx in (6,11,25,30):
        y=17 if cx in (6,30) else 15
        d.rounded_rectangle([cx-1,y,cx+1,y+5],radius=1,fill=M,outline=D)
        d.rectangle([cx-1,y,cx+1,y+1],fill=D)
    # wide fuselage
    fuse=[(18,3),(22,8),(23,17),(22,31),(14,31),(13,17),(14,8)]
    shape(d,[fuse],L)
    # bomb bay mid stripe + canopy
    d.polygon([(17,14),(19,14),(19,28),(17,28)],fill=M)
    d.ellipse([16,6,20,12],fill=D)
    d.ellipse([17,7,19,10],fill=M)
    d.point((18,3),fill=D); d.rectangle([16,30,20,32],fill=D)
    # wing panel lines
    d.line([(15,14),(3,19)],fill=M,width=1); d.line([(21,14),(33,19)],fill=M,width=1)
    return im

def airfield_cell():
    # 64px white glyph in the same ~40px centred box as the other
    # structure glyphs: diagonal runway w/ dashed centerline +
    # threshold bars, small control tower top-left. Negative detail
    # = transparent (the shape fill shows through).
    im=Image.new('RGBA',(64,64),T); d=ImageDraw.Draw(im)
    W=(255,255,255,255)
    # runway strip from bottom-left to top-right
    d.polygon([(16,52),(36,12),(52,12),(32,52)],fill=W)
    # centerline dashes (cut out), along centre (24,52)->(44,12)
    for t in [0.16,0.42,0.68,0.9]:
        x=24+20*t; y=52-40*t
        d.line([(x-1.7,y+3.4),(x+1.7,y-3.4)],fill=T,width=3)
    # threshold bars at both ends (cut out)
    d.line([(19,48),(31,48)],fill=T,width=3)
    d.line([(37,16),(49,16)],fill=T,width=3)
    # tower: cab + stem, left of the runway
    d.rectangle([10,14,22,22],fill=W)
    d.rectangle([13,22,19,34],fill=W)
    d.rectangle([12,17,20,19],fill=T)
    return im

f,b=fighter(),bomber()
# special atlas: append 2 cells
atlas=Image.open(f'{ROOT}/resources/atlases/special-unit-atlas.png').convert('RGBA')
atlas=atlas.crop((0,0,148,37))
new=Image.new('RGBA',(222,37),T); new.alpha_composite(atlas,(0,0))
new.alpha_composite(f,(148,0)); new.alpha_composite(b,(185,0))
new.save(f'{ROOT}/resources/atlases/special-unit-atlas.png')
# unit atlas: widen 17->19 cols, new cells stay transparent (never sampled)
ua=Image.open(f'{ROOT}/resources/atlases/unit-atlas.png').convert('RGBA')
ua=ua.crop((0,0,221,13))
newu=Image.new('RGBA',(247,13),T); newu.alpha_composite(ua,(0,0))
newu.save(f'{ROOT}/resources/atlases/unit-atlas.png')
# icon atlas: append airfield cell
ia=Image.open(f'{ROOT}/resources/atlases/icon-atlas.png').convert('RGBA')
ia=ia.crop((0,0,384,64))
newi=Image.new('RGBA',(448,64),T); newi.alpha_composite(ia,(0,0))
newi.alpha_composite(airfield_cell(),(384,0))
newi.save(f'{ROOT}/resources/atlases/icon-atlas.png')
# sprite files (31x31 like ships, centered crop of the 37 cell)
for name,im in [('fighter',f),('bomber',b)]:
    im.crop((3,3,34,34)).save(f'{ROOT}/resources/sprites/{name}.png')
    im.save(f'{ROOT}/resources/sprites/air-force/{name}.png')
airfield_cell().save(f'{ROOT}/resources/sprites/air-force/airfield-icon.png')
# pixel-rect SVG icons like CarrierPlaneIconWhite (180->white,130->#d1d5db,70->#6b7280)
cmap={180:'#ffffff',130:'#d1d5db',70:'#6b7280'}
def pixel_svg(im,path):
    bbox=im.getbbox(); crop=im.crop(bbox); w,h=crop.size
    rects=[]
    for y in range(h):
        for x in range(w):
            r,g,bb,a=crop.getpixel((x,y))
            if a>10:
                rects.append(f'<rect x="{x}" y="{y}" width="1" height="1" fill="{cmap[r]}"/>')
    svg=f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" shape-rendering="crispEdges">'+"".join(rects)+'</svg>\n'
    open(path,'w').write(svg)
pixel_svg(f,f'{ROOT}/resources/images/FighterIconWhite.svg')
pixel_svg(b,f'{ROOT}/resources/images/BomberIconWhite.svg')
# airfield SVG: vector runway, white/gray to match build bar icons
svg='''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><polygon points="16,52 36,12 52,12 32,52" fill="#ffffff"/><g stroke="#6b7280" stroke-width="3"><line x1="26" y1="49" x2="29" y2="42"/><line x1="31" y1="38" x2="34" y2="31"/><line x1="36" y1="28" x2="39" y2="21"/><line x1="19" y1="48" x2="31" y2="48"/><line x1="37" y1="16" x2="49" y2="16"/></g><rect x="10" y="14" width="12" height="8" fill="#ffffff"/><rect x="13" y="22" width="6" height="12" fill="#ffffff"/><rect x="12" y="17" width="8" height="2" fill="#6b7280"/></svg>
'''
open(f'{ROOT}/resources/images/AirfieldIconWhite.svg','w').write(svg)
print('done')
