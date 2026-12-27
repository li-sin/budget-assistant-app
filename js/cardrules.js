// 「刷哪張卡」的回饋規則檔：銀行官網有寫名字的店，全部建在這裡（2026-12-27 查）
// 換檔期要做的事：重查 src 網頁 → 改 PLANS 的 from／to → 改 LISTS 的店名。過了 to 的方案程式自動停用
const CardRules = (() => {
  const TS = 'https://www.taishinbank.com.tw/TSB/personal/credit/intro/overview/future/ab46dfa7-5d88-11f1-b50f-0050568c09e3';
  const SP = 'https://bank.sinopac.com/sinopacBT/personal/credit-card/introduction/bankcard/';
  const CHECKED = '2026-12-27';
  const PLANS = {
    chill: { card: '台新 Richart', name: 'Chill刷', rate: '3.3–10%', from: '2027-01-01', to: '2027-03-31', src: TS },
    pay:   { card: '台新 Richart', name: 'Pay著刷', rate: '3.8%／LINE Pay 2.3%', from: '2026-07-01', to: '2027-12-31', src: TS },
    day:   { card: '台新 Richart', name: '天天刷', rate: '3.3%', from: '2026-07-01', to: '2027-12-31', src: TS },
    big:   { card: '台新 Richart', name: '大筆刷', rate: '3.3%', from: '2026-07-01', to: '2027-12-31', src: TS },
    eat:   { card: '台新 Richart', name: '好饗刷', rate: '3.3%', from: '2026-07-01', to: '2027-12-31', src: TS },
    net:   { card: '台新 Richart', name: '數趣刷', rate: '3.3%', from: '2026-07-01', to: '2027-12-31', src: TS },
    trip:  { card: '台新 Richart', name: '玩旅刷', rate: '3.3%', from: '2026-07-01', to: '2027-12-31', src: TS },
    sport: { card: '永豐 SPORT', name: '運動達標＋指定支付／通路', rate: '最高 5%', from: '2027-01-01', to: '2027-06-30', src: SP + 'sportcard.html' },
    dawho: { card: '永豐大戶', name: '大戶／大戶Plus', rate: '3.5%／5%', from: '2027-01-01', to: '2027-06-30', src: SP + 'DAWHO.html' },
    green: { card: '永豐 Green', name: '精選綠色通路', rate: '5%', from: '2027-01-01', to: '2027-06-30', src: SP + 'cashcard.html' },
    eco:   { card: '星展 eco', name: '一般消費', rate: '1%', from: '2026-01-01', to: '2026-12-31', src: 'https://www.dbs.com.tw/personal-zh/cards/dbs_eco/index.html' },
  };

  // [方案, 回饋 %, 分類（也是搜尋關鍵字）, 店名（用 | 隔開；「店名=別名 別名」）, 特性]
  // 特性：food 餐廳（好饗刷也算）／food? 不一定登記為餐廳／small 多半走小額支付平台／conv 超商／ezcard 可用悠遊卡／fx 常用外幣結帳／tspay 要用台新Pay／line LINE Pay 也算
  const GYM = '健身工廠|Curves|喬山健康科技=Johnson|Welltivity|Nuli女力APP|摩曼頓|Anytime Fitness|超核心 Hypercore=超核心健身中心|DAZN|台北市運動中心=國民運動中心|新北市運動中心=國民運動中心';
  const LISTS = [
    ['chill', 10, '聚餐 火鍋 燒肉 餐廳', '詹記麻辣火鍋|萬客什鍋|海底撈|屋馬燒肉=屋馬餐廳|茶六燒肉堂|新村站著吃|燒肉政宗|碳佐麻里|雞湯大叔|gonna共樂遊|BRUN 不然|The Antipodean|貳樓|樂子 the Diner', 'food'],
    ['chill', 10, '酒吧 微醺 啤酒', 'Fake Sober|Draft Land|臺虎精釀=台虎 啜飲室|ABV系列|Bar TCRC|Bar Home|Phowa|MOONROCK'],
    ['chill', 10, '代駕 汽車', '台灣代駕|Motodomo 愛車管家'],
    ['chill', 10, '手搖 飲料 茶', '50嵐=五十嵐|五桐號|龜記|UG TEA|叮哥茶飲|可不可熟成茶行=可不可熟成紅茶|一沐日|大茗本位製茶堂|青山-青茶專業製作|季緣', 'small'],
    ['chill', 10, '咖啡 抹茶 飲料', '路易莎咖啡=louisa coffee|CAFE!N=cafein|%Arabica|COMPOSE COFFEE|万茶川|平安京茶事|Aki Matcha Bar|Orii Matcha|Naka Matcha', 'food?'],
    ['chill', 10, '壽司 炸雞 披薩 餐廳', '壽司郎|藏壽司|起家雞|bb.q CHICKEN|橋村炸雞|The Slice Shop', 'food'],
    ['chill', 5, '追星 唱片 kpop', 'WEVERSE|K-MONSTAR|微樂客|五大唱片|仙女樹|FANME|NOL', 'fx'],
    ['chill', 5, '追劇 影音 動漫 電子書 漫畫', '巴哈姆特|BOOK WALKER|Animate=安利美特|樂天KOBO|Readmoo讀墨|Netflix|Disney+|愛爾達'],
    ['chill', 5, '寵物 飼料 罐頭 貓 狗', '寵物公園|魚中魚寵物水族|東森寵物雲|汪喵星球|怪獸部落|寵物好事|寵物樂園'],
    ['chill', 3.3, '3C 相機 空拍機', 'DJI=大疆|Insta360'],
    ['chill', 5, '保健 營養 蛋白粉 乳清', '好好生醫|POPCARE好在乎|營養師輕食|VITABOX|MYPROTEIN|UrMart優馬選品'],
    ['chill', 5, '健身 運動 皮拉提斯', 'Anytime Fitness|健身工廠|超核心 Hypercore|KX PILATES|虎鐵健身|17FIT'],
    ['chill', 5, '服飾 球鞋 運動服 選物', 'Adidas=愛迪達|New Balance=NB|Nike=耐吉|lululemon|Pinkoi'],
    ['chill', 5, '家具 寢具 床墊', 'HAY|瑪黑家居|眠豆腐|UR LIVING'],

    ['pay', 3.8, '超商 便利商店', '全家=familymart 便利商店|7-11=統一超商 小七 seven', 'conv tspay'],
    ['pay', 3.8, '台新Pay', '新光三越=skm|Richart Mart|康是美|IKEA=宜家|NET', 'tspay'],
    ['pay', 3.8, '台灣Pay 3C 家電 手機', '神腦|燦坤|全國電子', 'tspay'],
    ['pay', 3.8, '台灣Pay', '美廉社|大樹藥局', 'tspay'],
    ['pay', 3.8, '日本 韓國 台新Pay+', '日本 LAWSON|日本 BicCamera|韓國 GS25|韓國 DAISO', 'tspay fx'],

    ['day', 3.3, '超市 量販 日常採買', '萬家福=家樂福|樂家康=家樂福|大買家|唐吉訶德=donki|LOPIA|智生活'],
    ['day', 3.3, '交通 計程車 叫車 火車', '臺鐵=台鐵|高鐵|台灣大車隊=55688|Yoxi|Uber（叫車）=優步|台灣Bolt'],
    ['day', 3.3, '交通 計程車 叫車', 'LINE GO=linego', 'line'],
    ['day', 3.3, '加油 充電 電動車', '中油直營=加油站|全國加油|全國特急電|源點EVOASIS|華城電能EVALUE'],
    ['day', 3.3, '停車', 'USPACE|Autopass（車麻吉）=停車', 'small'],
    ['day', 3.3, '藥妝 藥局 保養品 衛生紙', '寶雅=poya|康是美|屈臣氏=watsons|杏一醫療=杏一藥局|大樹藥局|丁丁藥局|佑全保健藥妝|健康人生藥局'],

    ['big', 3.3, '百貨 商場', '新光三越|遠東百貨|遠東SOGO=太平洋 崇光|漢神巨蛋|漢神百貨|漢神洲際|微風|台北101|遠東巨城|廣三SOGO|南紡購物中心|誠品生活=誠品線上|京站|三創生活|夢時代|統一時代=dream plaza|中友百貨|LaLaport（南港／台中）'],
    ['big', 3.3, 'outlet 商場', 'MITSUI OUTLET PARK=三井|華泰名品城|SKM Park Outlets'],
    ['big', 3.3, '家具 居家 收納', 'IKEA|特力屋|HOLA=和樂|宜得利=nitori|瑪黑家居'],
    ['big', 3.3, '服飾 衣服', 'UNIQLO=優衣庫|GU|ZARA|NET|lululemon'],

    ['eat', 3.3, '外送', 'Foodpanda=熊貓'],
    ['eat', 3.3, '餐廳 王品', '王品瘋Pay'],
    ['eat', 3.3, '售票 演唱會 門票', '拓元售票=tixcraft|KKTIX|年代售票|寬宏售票|OPENTIX兩廳院|FunNow'],
    ['eat', 3.3, '飯店 住宿', '台北晶華酒店|北投晶泉丰旅|礁溪晶泉丰旅|蘭城晶英酒店|台南晶英酒店|太魯閣晶英酒店|捷絲旅|君品酒店|雲品溫泉酒店|翰品酒店|兆品酒店|品文旅|台東寶桑町屋|烏來蘇卡利漫活|了了礁溪|台北萬豪酒店|高雄萬豪酒店|W HOTEL|台北喜來登|台北士林萬麗酒店|台北國泰萬怡酒店|台北六福萬怡酒店|永樂酒店|林口亞昕福朋喜來登|八里福朋喜來登|桃園喜來登|新竹豐邑喜來登|宜蘭礁溪福朋喜來登|台東桂田喜來登|澎湖福朋喜來登|然一酒店|台北寒舍艾美酒店|台北賦樂旅居|台北宿之酒店|台北中山雅樂軒|台北北投雅樂軒|台南安平雅樂軒|桃園大溪笠復威斯汀|宜蘭力麗威斯汀|台中李方艾美酒店|台中萬楓酒店|台中豐邑MOXY|花蓮潔西艾美酒店|煙波大飯店=煙波花時間 煙波城行 煙波館|老爺酒店=老爺行旅 老爺會館|福華大飯店=福華渡假飯店 雲林華安|台北漢來大飯店|高雄漢來大飯店|漢來日月行館|台北君悅酒店|高雄洲際酒店|臺中勤美洲際酒店|礁溪寒沐酒店'],
    ['eat', 3.3, 'KTV 唱歌', '錢櫃|好樂迪|ONCOR|sing!go|享溫馨'],

    ['net', 3.3, '網購', 'PChome=24h|東森購物|博客來=書|Richart Mart|PayEasy'],
    ['net', 3.3, '網購 海外', '淘寶|Amazon=亞馬遜|iHerb|SHEIN|Farfetch|Olive Young', 'fx'],
    ['net', 3.3, '線上課程', '知識衛星|Amazing Talker|Tutor ABC|Hahow|PressPlay'],
    ['net', 3.3, '遊戲 影音', 'MyCard|遊戲橘子|Steam|PlayStation=PS5 sony|Nintendo=任天堂 switch|Netflix|Disney+'],
    ['net', 3.3, 'AI 訂閱', 'Notion|Canva|Perplexity', 'fx'],

    ['trip', 3.3, '海外交通 網路 旅遊', 'Grab|SUICA=西瓜卡|ICOCA|PASMO|WOWPASS|AIRSIM', 'fx'],
    ['trip', 3.3, '機票 航空', '中華航空=華航|長榮航空|星宇航空|台灣虎航|國泰航空|華信航空|立榮航空|樂桃航空|阿聯酋航空|亞洲航空|酷航|捷星航空|新加坡航空|日本航空|越捷航空', 'fx'],
    ['trip', 3.3, '訂房 旅遊 住宿', 'Klook|KKday|Agoda|Booking.com|Trip.com|Airbnb|Hotels.com|Expedia', 'fx'],
    ['trip', 3.3, '旅行社 旅遊', '雄獅旅遊|易遊網|東南旅遊|可樂旅遊|長汎假期|五福旅遊|喜鴻假期|易飛旅遊|燦星旅遊|加利利旅行社|鳳凰國際旅行社|山富旅遊|行健旅遊'],

    ['sport', 5, '健身 運動', GYM],
    ['sport', 5, '藥妝 藥局 健檢', '屈臣氏|康是美|寶雅|好心肝健檢中心|杏一醫療|大樹藥局|丁丁藥局|新高橋藥局'],
    ['sport', 5, '遊戲 app', 'App Store=apple 訂閱|Google Play|Nintendo|PlayStation|Steam'],

    ['green', 5, '餐廳 綠色餐飲', '藏壽司|築間幸福鍋物|miacucina|小小樹食|陽明春天|屋馬燒肉|熱浪島南洋蔬食茶堂|草蔬宴義式蔬食|原素食府|三個傻瓜印度蔬食|東風新意|養心茶樓|山海樓|農人餐桌', 'food'],
    ['green', 5, '咖啡 早餐 麵包', '星巴克=starbucks|路易莎咖啡|摩斯漢堡=mos|義美食品|馬可先生麵包坊|一之軒', 'food?'],
    ['green', 4, '早餐', 'Q burger|麥味登', 'small'],
    ['green', 5, '飯店 住宿', '捷絲旅|台北晶華酒店|北投晶泉丰旅|礁溪晶泉丰旅|蘭城晶英酒店|台南晶英酒店|太魯閣晶英酒店|承億酒店／文旅|煙波大飯店|翰品酒店|希爾頓酒店|國賓大飯店|福容大飯店|新驛旅店|兆品酒店|圓山大飯店|城市商旅|遠雄悅來大飯店|凱撒大飯店|老爺酒店'],
    ['green', 5, '電影 影城', '威秀影城|新光影城|喜樂時代影城'],
    ['green', 5, '售票 演唱會 門票', '寬宏售票|KKTIX|拓元售票|年代售票'],
    ['green', 5, '行動電源', 'ChargeSPOT'],
    ['green', 5, '健身 運動', GYM],
    ['green', 5, '遊戲 app', 'App Store|Google Play|Nintendo|PlayStation|Steam|暴雪娛樂=blizzard 暴雪'],
    ['green', 5, '3C 家電 蘋果 apple', '全國電子|STUDIO A|Straight A'],
    ['green', 5, '超市 量販', '萬家福|樂家康|愛買'],
    ['green', 5, '服飾 衣服', 'UNIQLO|H&M|ZARA|GU|GAP|NET'],
    ['green', 5, '有機 保養品 保健 洗髮精', "O'right 歐萊德=oright|AESOP|10/10 hope|Green & Safe|台灣主婦聯盟|里仁|棉花田生機園地|聖德科斯|義美生機|統一生機|綠藤生機|茶籽堂|艾瑪絲 AROMASE|長庚生技|大研生醫|營養師輕食|安永鮮物|野菜村有機生活館|無毒的家|無毒農|健康食彩|直接跟農夫買"],
    ['green', 5, '交通 共享機車 充電 電動車', 'iRent|GoSmart|GoShare|Gogoro Network|Wemo Scooter|LINE GO|TESLA充電=特斯拉|宏碁智通|裕電俥電|全國特急電|特爾電力=TAIL|華城電能EVALUE|SharkParking蝦趴|ZOCHA|BEGIN|源點EVOASIS|eMoving|電電數位'],
    ['green', 5, '捷運 交通', '臺北捷運=台北捷運|新北捷運|桃園捷運|臺中捷運=台中捷運|高雄捷運', 'ezcard'],
    ['green', 5, '公益 捐款', '荒野保護協會|臺灣寶島淨鄉團|臺灣海洋保育與漁業永續基金會'],
    [null, 0, '超商 便利商店', '萊爾富=hilife|OK超商=okmart', 'conv'],
  ];

  // 同名的店合成一筆：{ name, find, flags:Set, plans:[{ key, rate }] }
  const STORES = (() => {
    const map = new Map();
    for (const [key, rate, kind, names, flags] of LISTS) for (const raw of names.split('|')) {
      const [name, alias = ''] = raw.split('=');
      const s = map.get(name) || { name, find: '', flags: new Set(), plans: [] };
      s.find += ` ${alias} ${kind}`;
      (flags || '').split(' ').filter(f => f && f !== 'tspay' && f !== 'line').forEach(f => s.flags.add(f));
      if (key) s.plans.push({ key, rate, tspay: /tspay/.test(flags || ''), line: /line/.test(flags || '') });
      map.set(name, s);
    }
    return [...map.values()];
  })();

  const alive = (key, day) => day >= PLANS[key].from && day <= PLANS[key].to;   // day＝'YYYY-MM-DD'
  return { PLANS, STORES, CHECKED, alive };
})();

window.CardRules = CardRules;
