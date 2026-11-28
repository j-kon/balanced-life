INSERT INTO public.monthly_themes (month,title,description) VALUES
(1,'Gratitude, Identity & Intentionality','Beginning the year with thanksgiving, a clear sense of identity in Christ, and daily spiritual habits.'),
(2,'Love, Family, friendship Relationships & Healthy Connections','Nurturing godly love, honouring family, choosing wise friendships, and setting healthy relational boundaries.'),
(3,'EMOTIONAL INTELLIGENCE • SELF-AWARENESS • RESILIENCE','Understanding your emotions, responding with grace under pressure, and building resilience through faith.'),
(4,'ACADEMIC / CAREER EXCELLENCE • SKILLS • CONSISTENCY','Pursuing diligence in study and work, sharpening your gifts, and practicing faithful consistency.'),
(5,'SELF-DISCOVERY • CONFIDENCE • PURPOSE • A HABIT OF PRAYER','Uncovering God''s purpose for your life and anchoring your confidence in a steady life of prayer.'),
(6,'FINANCIAL WISDOM • WORK • STEWARDSHIP','Learning contentment, generosity, wise resource management, and faithful stewardship early in life.'),
(7,'LEADERSHIP • RESPONSIBILITY • INFLUENCE','Leading by example, taking ownership of your choices, and being a Christlike influence in your community.'),
(8,'HOLINESS • THE FEAR OF GOD • HEALTHY LIVING','Walking in purity, reverencing God in private and public, and caring for your mind and body.'),
(9,'LEARNING • DIGITAL DISCIPLINE • OPPORTUNITY','Redeeming your time online, cultivating lifelong curiosity, and stewarding every season of opportunity.'),
(10,'NONCONFORMITY • COURAGE • BEING DIFFERENT IN A CHANGING WORLD.','Standing firm in conviction, resisting peer pressure with grace, and shining brightly in a shifting culture.'),
(11,'THE HOLY SPIRIT • SPIRITUAL GIFTS • SERVING GOD','Walking in step with the Holy Spirit, discovering spiritual gifts, and serving others wholeheartedly.'),
(12,'THE FRUIT OF THE SPIRIT • JESUS'' BIRTH • GRATITUDE • PRAYER FOR THE NEW YEAR','Reflecting Christ''s character, celebrating the incarnation, and preparing your heart in gratitude for the year ahead.')
ON CONFLICT (month) DO NOTHING;

INSERT INTO public.subscription_plans (name,months,amount_kobo,active) VALUES
('Monthly',1,100000,false),
('Quarterly',3,270000,false),
('Six months',6,480000,false),
('Yearly',12,850000,false)
ON CONFLICT (months) DO NOTHING;

INSERT INTO public.settings (key,value) VALUES
('siteTitle','The Balanced Life Devotional'),
('siteTagline','Godliness for the heart. Wisdom for the journey. Growth for the whole person.'),
('brandStatement','Building Minds. Shaping Character. Creating Balanced Lives.'),
('siteHeadline','Growing up is a journey. Make every day count.'),
('siteSubheadline','365 Days of Connecting with Jesus with holistic development.'),
('targetAudience','Teenagers & Young Adults | Ages 13–25'),
('organizationName','Cossy Teens Consult Enterprises'),
('organizationDescription','Cossy Teens Consult Enterprises is a professional counselling and mentorship hub committed to helping teenagers and young adults grow with balance. Its work helps young people build strong faith, sound character, healthy relationships, emotional wisdom, life skills, and the confidence to live purposefully.'),
('authorName','Mrs. Adindu Ogechukwu Constance Nwisi'),
('authorTitle','Certified Counselling Practitioner & Lead Consultant, Cossy Teens Consult Enterprises'),
('authorBio','Adindu Ogechukwu Constance Nwisi is a Certified Counselling Practitioner, writer, preacher, public speaker, and the Lead Consultant of Cossy Teens Consult Enterprises. She has worked with teenagers and young adults for over a decade. Her journey with God began as a child—she began using devotionals as far back as Primary Four and gave her life to Christ in Primary Six. Her passion is rooted in a simple desire: to help young people know God for themselves, discover who they are, and grow holistically in every important area of life.'),
('contactEmail','cossyteensconsult@gmail.com'),
('contactPhone','+2349055002143'),
('contactSecondaryPhone','+2349113708399'),
('contactWebsite','cossyteens.com'),
('contactAddress','Abuja, Nigeria'),
('hardcoverPriceKobo','500000'),
('hardcoverAvailability','available'),
('hardcoverNote','Printed copies of the 2027 edition are available at ₦5,000 for individual readers, parents, schools, churches, and youth organizations.'),
('digitalEditionPriceKobo','350000'),
('digitalEditionAvailability','available'),
('digitalEditionScope','edition_2027'),
('digitalAccessDurationMonths','12'),
('digitalEditionNote','One payment of ₦3,500 grants 12 calendar months of online reading access to the 2027 edition of The Balanced Life Devotional (starting January 1, 2027 for early purchases, or from payment verification thereafter). Manual 12-month renewal is supported with no automatic recurring charges.'),
('printedBookStockCount',''),
('deliveryPricingMode','quotation_required'),
('defaultDeliveryFeeKobo',''),
('deliveryPolicyNote','Delivery charges depend on your delivery address and quantity. Submit your order details to receive a delivery quotation for your approval before payment.'),
('bulkDiscountNote','Bulk orders for parents, schools, churches, youth groups, and organizations qualify for a custom discount approved by the author.'),
('bankTransferEnabled','false'),
('bankTransferInstructions','Transfer the exact approved amount to one of the official Cossy Teens Consult Access Bank accounts below, then submit your payment reference. Orders are activated or dispatched only after an administrator confirms settled funds.'),
('allowRegistration','true'),
('enableAutoRenewal','false'),
('renewalReminderDays','7'),
('bankAccountsJson','[]')
ON CONFLICT (key) DO NOTHING;

