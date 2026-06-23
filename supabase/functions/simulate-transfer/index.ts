import { serve } from "https://deno.land/std@0.224.0/http/server.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const { owner, params } = await req.json();
    const { fromMint, toMint, amount } = params;

    // Usamos el endpoint /order de la v2 (Meta-Aggregator)
    // Nota: Necesitas enviar tu x-api-key en los headers si tienes una clave del portal de Jupiter
    const orderResponse = await fetch(
      `https://api.jup.ag/swap/v2/order?` + new URLSearchParams({
        inputMint: fromMint,
        outputMint: toMint,
        amount: amount.toString(), // En unidades atómicas
        taker: owner,
        slippageBps: "50",
      }),
      { 
        headers: { 
          "x-api-key": Deno.env.get("JUPITER_API_KEY") || "" 
        } 
      }
    );

    const order = await orderResponse.json();

    if (!orderResponse.ok || order.error) {
      throw new Error(order.error || "Failed to get order from Jupiter");
    }

    // Retornamos el objeto 'order' completo al frontend.
    // El frontend recibirá: transaction (base64) y requestId.
    return new Response(
      JSON.stringify({ 
        transaction: order.transaction, 
        requestId: order.requestId 
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );

  } catch (e: any) {
    return new Response(
      JSON.stringify({ error: e.message }), 
      { status: 500, headers: corsHeaders }
    );
  }
});