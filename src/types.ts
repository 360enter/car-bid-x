export type AuctionStatus = "live" | "scheduled" | "ending" | "sold" | "reserve" | "buy-now";

export interface Vehicle {
  id: string;
  slug: string;
  year: number;
  make: string;
  model: string;
  trim: string;
  vin: string;
  lot: string;
  mileage: number;
  location: string;
  seller: string;
  category: string;
  condition: string;
  titleStatus: string;
  primaryDamage: string;
  secondaryDamage: string;
  currentBid: number;
  buyNow: number;
  reserveMet: boolean;
  auctionStatus: AuctionStatus;
  auctionType: "Live Auction" | "Timed Auction" | "Buy Now" | "Sealed Bid";
  endsIn: number;
  auctionDate: string;
  watchers: number;
  bids: number;
  images: string[];
  specs: {
    engine: string;
    transmission: string;
    fuel: string;
    drivetrain: string;
    color: string;
    interior: string;
    body: string;
    keys: boolean;
  };
  inspectionNotes: string;
  repairEstimate: number;
  shippingEstimate: number;
  financingMonthly: number;
}

export interface BidEvent {
  id: string;
  bidder: string;
  amount: number;
  time: string;
  source: "Web" | "Autobid" | "Mobile" | "Floor";
}

export interface Metric {
  label: string;
  value: string;
  delta: string;
  tone: "good" | "warn" | "neutral";
}
